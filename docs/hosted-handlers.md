# The request handlers

Hosted plan v3, section 4.3, items S4 and S5. The code is in `src/handlers/`. Both handlers are exported from `src/hosted-entry.ts`.

A Cloudflare Durable Object gives a Web Standard `Request` to a handler and returns the `Response`. A handler opens no listener and keeps no session. No tenant, agent, request or credential data is kept in module state (see "Isolation"). Self-hosted Warden uses the same web core through a Node bridge. Its MCP listener keeps its sessions.

## What the Durable Object supplies

| Input | Handler | Rule |
|---|---|---|
| The context | both | One `TenantContext` for one tenant (`AnyTenantContext`). A handler serves this context and no other one. |
| `Config` | MCP | The config of this tenant. |
| `tenant` | both | Required. The tenant id of the context, from a trusted source (the Durable Object), never from the request. MCP: a principal of another tenant gets 401 at the initial check, before any store is read; the later checks are `assertCurrent` (step 7). Web: an owner session of another tenant at the first check gets the answer of no session before any `AdminApi` call. A later check that finds another tenant also gives the answer of no session, but an `AdminApi` read can already have run before it. |
| `Authenticator` | MCP | Required. It turns the signed assertion into a `Principal`. The tenant, the agent and the principal come only from it. A URL, a header that the caller chose and a tool argument never select them. |
| `OriginPolicy` | both | Required. The caller gives the allowed hosts. MCP, hosted: `new McpOriginPolicy(hosts, { scheme: "https", strict: true })`. Web: `new WebOriginPolicy(hosts)`. |
| `OwnerAuth` | web | Required. It turns the signed owner identity into an `OwnerSession` with a CSRF token. |
| `AdminApi` | web | Required. The owner's commands for this context. |
| `AssetManifest` | web | Required. The static files and the hashed URL of each one (item S6). The pages ask it for every URL. |
| `limits` | MCP | Optional. `maxBodyBytes` (default 1 MiB), `maxFeedbackBodyBytes` (default the feedback limit) and `bodyDeadlineMs` (default none). The constructor reads each property once (a getter or a non-enumerable property counts) and keeps only the numbers. A value that is not a positive integer, or a getter that throws, makes the constructor throw `The MCP limit <name> must be a positive integer.` |
| `googleCallbackHosts` | MCP | Optional, self-hosted only. A hosted context must not set it: the constructor then throws (see "The Google callback"). The constructor reads it once and keeps its own copy. |
| `maxFormBytes`, `formDeadlineMs` | web | Optional. Default 16 KiB, and no deadline. |
| `WebRequestInfo` | web | Optional, for each request: `secure` (default: the URL scheme is https) and `client` (default "unknown"). |

The Durable Object must pass the `Host` header that the browser or the agent sent. The handlers check that header, not the URL.

## The MCP handler

`createMcpFetchHandler(deps)` returns `(request: Request) => Promise<Response>`. A second, optional argument replaces the server and transport constructors. Only tests use it.

### Order of the checks

1. The path. `/mcp` and `/warden` (an exact alias). Every other path gets 404 `not found`. `/oauth/google/callback` is served only when `googleCallbackHosts` is set (see "The Google callback").
2. The Host header, then the Origin header (`OriginPolicy`). A refusal gets its status (403) and message.
3. The `Authenticator`. No principal, a principal of another tenant, or an agent that is not in this context: 401 `unauthorized` with `WWW-Authenticate: <challenge>`. The answer does not say why. Right after `authenticate()` the handler copies the values of the principal (tenant, agent id, method, binding, scopes) into a frozen object. The tenant check, the agent lookup, every authority check and the SDK `authInfo` use only this copy, and the agent that a later check finds must have the original agent id. An adapter must give stable `Principal` values for one request and must key `assertCurrent` on these values, not on the object identity: the handler passes the copy, not the object that `authenticate()` returned.
4. The method. Only POST. GET, DELETE, HEAD and every other method get 405 with `Allow: POST`.
5. The body. The limit holds while the stream is read, and a `Content-Length` over the limit is refused before the read. Over the limit: 413 `body too large`. A stream that fails, a locked body, a used body (`request.bodyUsed`, also a body that a caller read in part and then released), a client abort, more than 1000 empty chunks in a row, or more read calls than the cap (the limit in bytes plus 1001): 400 `invalid request`. Past `bodyDeadlineMs`: 408 `request timeout`, also for a stream that is always ready and for a stream whose last read ends after the deadline. Not JSON: 400 `invalid JSON`. A larger body is accepted only for one `tools/call` of `submit_feedback`, and only in a profile that has that tool, as in `src/http.ts`.
6. The message. A JSON array: 400 with code -32600 `batch not supported`. A JSON value that is not an object (null, a number, a string, a boolean): 400 with code -32600 `invalid request`.
7. The authority again. `isAuthorized` is `authenticator.assertCurrent(principal)`, and the agent must keep its approval settings. The handler runs it three times: after the body arrives, after `server.connect`, and right before the answer leaves (for every method, also `initialize` and `tools/list`). The last check runs after the cleanup (`server.close()` and `transport.close()`), in the outer function, so an authority that ends during the cleanup also counts. A failure gets the same 401 as step 3, with no tool list and no data. A ready SDK answer is then dropped unread: its body is cancelled.
8. The SDK transport: 406 for an `Accept` header without `application/json` and `text/event-stream`, 415 for a `Content-Type` that is not JSON, 400 for a request other than `initialize` with an `MCP-Protocol-Version` that the SDK does not support. `initialize` with an unknown version gets the latest version of the SDK.

The tool calls also run `isAuthorized` at delivery, as on the Node path (see "Stateless semantics").

Every error body of the handler is JSON-RPC: `{"jsonrpc":"2.0","error":{"code":-32000,"message":"..."},"id":null}`. An unexpected error of the handler gets 500 `internal error`. The log gets the fixed line `[warden] request error: <class>`, where `<class>` is the name of the error class when it is a plain identifier, else `unknown`. The message of such an error never reaches the answer or the log. This does not hold for an exception inside a tool: the SDK turns it into a tool result with `isError: true` and the exception message, with HTTP 200, so that message can reach the agent (see "Known gaps").

Every answer has `Cache-Control: no-store`: a success, an SDK error, an auth failure, 404, 405 and 500. A HEAD request gets the status and the headers of its answer (405 with `Allow: POST` after the auth check, 401 before it) and no body.

### What the SDK sees

The SDK copies the headers and the URL of its `Request` into `extra.requestInfo` of each tool call. So the handler gives the SDK a new `Request`: the same origin, the fixed path `/mcp`, no query, and only the headers `Accept`, `Content-Type` and `MCP-Protocol-Version`. The parsed body goes separately. The `Authorization` header, cookies, an assertion header and the query never reach a tool.

The SDK gets the principal as `authInfo`: `token` is `principal.binding`, `clientId` is `principal.agentId`, `scopes` are the principal's scopes.

### Stateless semantics

- Each POST gets a new `McpServer` from `buildMcpServer` and a new `WebStandardStreamableHTTPServerTransport` with `sessionIdGenerator: undefined` and JSON answers. The `finally` block starts before the abort listener and both constructors. It removes the listener and closes what was built, also after an error in a constructor, after an error in the request and after a client abort. A server or a transport is never used again. `server.close()` also closes its transport (the SDK protocol close calls `transport.close()`). The direct `transport.close()` after it is the fallback for a connect that failed before the server owned the transport. On a normal request the transport is therefore closed twice. That depends on an idempotent close: SDK 1.32.2 returns at once on the second call. A change of the SDK must keep that, or the handler must track who owns the transport.
- When `buildMcpServer` throws after its `ToolSet` subscription, it removes that subscription before the error leaves it.
- No `Mcp-Session-Id` is issued. An incoming `Mcp-Session-Id` has no effect: no table of sessions exists.
- `initialize` gets its normal answer, with no session id. A request that is not `initialize` needs no `initialize` before it.
- A notification (such as `notifications/initialized`) gets 202 with no body. A stateless server writes no `[warden] session:` log line: a new server never saw the client's `initialize`, so the line would say nothing true.
- At delivery, the tools run `isAuthorized` again, as on the Node path. A principal that lost its authority during the request gets no data. The handler checks it again after `server.connect` and before the answer leaves, after the cleanup (step 7).
- No stream exists, so Warden never asks for a client form (elicitation) in this mode. A tool-set change shows at the next request. The approval path depends on the agent's mode. See "Known gaps".
- A client abort (`request.signal`) aborts the tool call and ends the request with 400 `request aborted`.

### The Google callback

`googleCallbackHosts` is absent by default, and the path then gets 404. Only a self-hosted caller sets it. In the hosted profile the callback must stay off: the broker owns the Google OAuth there, and this route would be a second path that takes an OAuth code. `createMcpFetchHandler` throws `createMcpFetchHandler: the hosted profile cannot serve the Google callback. Leave googleCallbackHosts absent.` when a hosted context gets the option, also an empty set. The constructor reads the option once and keeps a copy of the set. A later change to the options object or to the original set changes nothing: a hosted handler keeps 404. The other values that the handler uses (the tenant, the ports and the limits) are also read once, at construction. The host check compares the full `Host` value (with its port) with each allowed entry. An entry with a port accepts only that port. An entry without a port accepts any port, as on the Node path.

## The web handler

`createWebFetchHandler(app, options)` returns a function `(request: Request, info?: WebRequestInfo) => Promise<Response>`. It also has `routes` (the route table) and `handleInput(input)` (for the Node bridge).

- The routes are the routes of the owner web app. `src/web/routes.ts` lists the access of each one. The sign-in form (`/login`) and `/logout` exist only when `signIn` is set. Only the self-hosted bridge sets it. Without it, an owner route without a session gets 401 `Sign in first.`, `/api/*` gets 401 JSON, and the pages show no sign-out control.
- The Host header is checked on every request (421). A host in `httpsHosts` that arrives without TLS gets 421 `Use the HTTPS address.`
- The request target is parsed one time. A target that two parsers can read in two ways gets 400 `Bad request.` before the routes and before the owner check: a path that starts with `//`, an encoded slash (`%2f`) or backslash (`%5c`), a backslash, or a target that is not a path. The Node bridge applies this rule to the raw target and to the parsed path. The fetch handler applies it only to the parsed path (`request.url`), because it never sees the raw target. The two paths can therefore differ. An encoded separator inside a segment that a dot segment removes is one case: `/%2f/../rules` gets 400 on the Node bridge (the raw target has `%2f`), but the URL parser of the `Request` resolves it to `/rules`, so the fetch handler serves `/rules` after the owner check. A dot segment is resolved by the one parse, as before. A dot segment that leaves `//` at the start of the parsed path (`/a/..//rules`, also with `%2e`) gets 400 on both paths.
- A Web Standard `Request` can normalize the URL before the handler sees it: the URL parser turns a backslash into a slash and resolves dot segments. So a backslash that the client sent reaches the fetch handler as a slash, and the handler cannot refuse it. Only the Node bridge sees a raw backslash and refuses it.
- Any method other than GET, HEAD and POST gets 405 with `Allow: GET, HEAD, POST`.
- An owner session counts only when its tenant is the handler's `tenant`.
- The first owner check of a request gives the original tenant, user and CSRF token. The handler copies these three values; it keeps no reference to the object of the adapter. Every later check compares with these originals, never with the session of a later check. A different tenant, user or CSRF token at any later check gives the answer of no session.
- Every POST passes the Origin and `Sec-Fetch-Site` check (403). An owner POST then needs a form body (415 for another type, 413 over the limit, 400 for a failed, aborted, locked or used read, for more than 1000 empty chunks in a row or for more read calls than the cap, 408 past `formDeadlineMs`). The fetch handler passes `request.bodyUsed`, so a body that a caller read in part and released gets 400; that check comes after the owner check, as every body check. After the form arrives, the handler asks the `OwnerAuth` again. No session or a different session then: the answer of no session, and nothing changes. The form must carry the original CSRF token (403).
- Each state change asks the `OwnerAuth` once more, right before its `AdminApi` change, after its last asynchronous lookup: the Drive folder and calendar lookups of a rule target, the rule lookup before an update or a removal, and also an approval answer, a withdrawal and a trust setting. Else: the answer of no session, and no `AdminApi` change runs. The guarantee covers changes, not reads: a read such as `admin.rules.get()` can already have run before the failed check.
- A refusal page after an asynchronous gap (a missing or ambiguous rule target, a rule that does not exist, an approval refusal, a missing audit entry, the common 404 page) asks the `OwnerAuth` first, before it reads the data of the page. Every owner answer also asks the `OwnerAuth` right before it leaves: a page, an `/api/*` answer (also the 404 of an unknown `/api/*` path), a refusal and a redirect (303). A redirect can depend on protected data (a grant rule at a rule id, the result of an approval), so a session that ended meanwhile gets the answer of no session and no protected `Location` header. Only `/logout` is exempt: it ends its own session. When this last check fails after a change completed, the change stays committed: the handler does not retry it and does not undo it, and the answer is the normal answer of no session. The `AdminApi` commit is the authority check of the change itself (see the next items).
- An exception of the `OwnerAuth` becomes a private error class at each check. No route catches it, so an error class of a route (such as `OwnerDecisionError` or `RuleInputError`) that an adapter throws cannot reach a refusal page. The answer is the fixed 500 `Internal error.`
- An `AdminApi` call itself can take time. The handler cannot check the owner inside it. The hosted `AdminApi` adapter must verify the authority of the owner when it commits a change.
- Every answer has the security headers: CSP, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, the two cross-origin headers and `Cache-Control: no-store`. Only a static file with the current `?v=` hash gets `Cache-Control: private, max-age=31536000, immutable`.
- An unexpected error gets 500 `Internal error.` The log gets `[warden-web] error: <class>`, never the message.
- Each `Set-Cookie` is a header of its own.
- A HEAD answer has the headers of the GET answer and no body.
- Names for rule sentences (chats, Notion pages, calendars, Drive folders) are asked again for each page. With `cacheNames: true` the handler keeps them in memory and uses them again for one minute. The age of an entry is checked only when the entry is read again. An old entry is not erased: it stays in memory until a later read replaces it or the handler is dropped. The self-hosted bridge sets it, as before. The connectors (Notion, Granola) keep their own caches, also without `cacheNames`. The web name caches write nothing to storage. This statement is only about these caches: approval records do store some upstream names (see "Known gaps").
- A client abort (`request.signal`) stops only the read of the form body. The web lookups (names, folders, calendars) and the `AdminApi` calls do not get the signal.

`startWeb` in `src/web/server.ts` is the Node bridge. It opens the listeners, makes the local defaults (the local tenant, the owner token sign-in, the local `AdminApi`, the package files), and copies the status, the headers and the body of the core's `Response` to the `ServerResponse`. Every route is in the core. No route stays on the Node path.

A form over the limit on the Node bridge, with a declared `Content-Length` or without one, gets a readable 413 when the rest of the body is 1 MiB or less. The core cancels the body stream. The cancel of the bridge stream starts the drain at once (`req.resume()`), before the bridge writes the answer: Node reads and drops the rest of the body, up to 1 MiB. A longer rest destroys the request, and the connection closes. The client can then see the close before it reads the 413, or not see the 413 at all. A raw socket test sends an endless chunked body and proves that the connection closes and that a new connection works. Before this change the bridge closed the connection at once, and the client saw a reset. The body stream of the bridge removes its own listeners on end, error, close and cancel, and a request that closed before the read (a client that left during the owner check) fails the read at once.

The bridge copies the whole answer into one buffer, then calls `writeHead` and `end` once, as the old code did. It sets no `Content-Length`, so Node frames an HTTP/1.1 answer with a body as chunked, as before. The framing did not change.

The old renderer calls keep working: `layout(page)` in `src/web/html.ts`, `connectionsPage(view, now, csrf?)` and `connectors()` (with the rendered `icon`) in `src/web/pages/connections.ts` and `src/web/pages.ts`, and `overviewPage(view, now)` in `src/web/overview.ts`. They use the package files. The handler uses the asset-aware forms in `src/web/html-core.ts`, `src/web/pages/connections-core.ts` and `src/web/overview-page.ts`, which never read the disk.

## Isolation

- No tenant, agent, request or credential data in module state. Durable Objects of one class can share an isolate, so a module value is shared by every tenant in it. `scripts/check-module-state.mjs` checks each module that the hosted entry reaches.
- Some module values are shared on purpose, and they hold no tenant data: tenant-independent schema caches and counters (mutable), and fixed formatters. Each has a `module-state-ok` comment with its reason: the tool schema objects and their JSON Schemas in `src/mcp/tools.ts` (built from code only, never from a tenant, an agent or the config), the two build counters there, and the three date formatter values in `src/web/words.ts` (immutable, keyed by the process time zone). `test/handlers-mcp.test.ts` builds the full hosted tool list and the JSON Schemas of two tenants with different config, sources, rules and agent settings, in several orders and at the same time, and compares each answer with the answer of a fresh module graph.
- `warmToolSchemas` does not run at module load. The schemas are built at the first request that needs them.
- No `AbortController` is shared between requests.

## What the handlers guarantee, and what they do not

The handlers release what they own when a request ends: the abort listener on `request.signal`, the body reader lock, the body timers (the deadline timer and the short `setTimeout(0)` turns that a long read gives the event loop), the server, the transport and the server's `ToolSet` subscription.

Timers: the body read starts timers, and it clears them before it returns. The web lookup helpers also start timers: the wait limit of a name list (`src/web/pickers.ts`, `src/web/chat-names.ts`) and of a rule target list (`src/web/targets.ts`). Each helper clears its own timer when its wait ends. The handlers do not clear timers that a provider starts (a Google request with its own timeout or retry delay). A test counts the timers of a full MCP request and finds none left.

The body read awaits each `reader.read()` directly, with one abort listener and one deadline timer for the whole read. It keeps no promise for each chunk. It gives the event loop a turn after at most 256 reads that completed at once, whatever the clock says, and earlier (every 64 reads) when 4 ms or more passed. So the deadline timer and an abort get a turn also when `Date.now()` does not move. It checks the deadline against the clock before each read, after each read and after each turn. The read calls have a cap (the limit in bytes plus 1001), so a stream that gives one byte after each run of empty chunks stops with 400.

MCP: a tool call can start work that the handler does not own, such as a Google Drive or Calendar request with its own timeout and retry delay. At a client abort the handler stops its wait for that work, and the tool gets the abort signal. Work that ignores the signal can go on until it ends by itself. Its result reaches nobody.

Web: only the form read gets the abort signal. The handler does not stop its wait for a name lookup, a target lookup or an `AdminApi` call at a client abort.

## What the Durable Object and the hosted adapters must check

The handlers trust what the Durable Object passes in. These checks belong to the Durable Object and the hosted adapters, not to the handlers:

- The tenant. The Durable Object verifies the signed assertion and passes the tenant id of its own context. The `OwnerAuth` adapter verifies the stored owner of that tenant.
- The authority of the owner at commit. The web handler checks the owner right before each `AdminApi` change. The hosted `AdminApi` adapter must verify it again when it commits the change.
- The Google callback stays off (the constructor refuses it in the hosted profile).
- TLS. The `scheme` of `McpOriginPolicy` checks only the text of the Origin header. The hosted boundary must refuse a request that did not arrive over TLS.
- The header size and the header count. The handlers read only the headers that they need.
- The read-only connector scope of the beta. See "Known gaps".
- The approval path of a stateless agent. See "Known gaps".
- No storage of upstream names in approval records. Calendar, Drive and Gmail are done (see "Hosted data seams"). The rest is in "Known gaps".

## Known gaps for hosted, tracked outside this PR

These are existing behaviors of the connectors and of the hosted profile. They need a separate decision. Nobody may assume that they are solved:

- Approval records store upstream names. In the hosted profile, Calendar, Drive and Gmail no longer do (see "Hosted data seams"). The remaining items: Notion and Granola descriptions go into `pending_requests` (the operation and the question). They stay after the decision. A hosted storage format with identifiers only is needed for them.
- Gmail attachment handles: in the hosted profile, the handle row holds only identifiers, fixed values and salted hashes (see "Hosted data seams"). An expired handle row stays in the table until another handle is created.
- Rows from before this change keep what they stored. Hosted pending requests and handles that an older core wrote can hold names, addresses and Gmail types. The hosted flows no longer read such a request: an operation without `HOSTED_OPERATION_FORMAT` is unreadable, so its question and summary are not shown, returned or copied, and an old handle type gives `not_available`. The rows themselves stay until they expire or the hosted service removes them. The audit entries form a hash chain, so old audit rows need a separate decision.
- The stateless approval path can be none. The default agent mode is client. A stateless server has no client form capability, and the hosted profile turns off chat approval. So a client or native agent gets `no_approval_path`. The hosted service must create owner-mode agents, or Warden needs an explicit hosted owner fallback.
- No hosted read-only connector capability. Drive and Calendar write tools appear when the account's scopes allow them. A tool that is visible is not a permission to write: the connector policy checks still apply. But the hosted profile does not forbid the write tools, and a Drive read scope alone can turn on the tool group that holds write tools. No test pins a read-only restriction for the hosted beta.
- The hosted instructions name tools that the hosted profile turns off (`approve_request`, `submit_feedback`).
- The abort signal does not reach most provider calls (Drive, Calendar and Gmail reads of a tool call, the web name lookups), their retry delays or their pagination. Only the hosted approval page display read stops its token wait, its HTTP request and its retry wait at the deadline.
- The SDK turns an exception of a tool into a tool error with the exception message, with HTTP 200. That is also the behavior of the Node path. A wrapper around each tool callback with fixed messages is a separate change.
- An MCP request reads the tool sources' stamps through `ToolSet.available()`, also in the hosted profile. The stamps come from the context's credential and token stores (the CredentialStore port). The file stamp helpers (`src/runtime/file-stamps.ts`) are no longer reached from the hosted graph, and `check:hosted-imports` pins that. A hosted adapter must make `stamp()` cheap and free of file access. No test forbids a file access during an MCP request.
- The upstream MCP client (`src/upstream/mcp.ts`) uses the SDK client, which validates tool output schemas with Ajv. Ajv compiles a schema to code at run time, which can need dynamic code generation. That is not tested in workerd.
- Connector caches (Notion, Granola) and the web name caches check the age of an entry only when it is read again. They do not erase old entries.

## Hosted data seams

These items apply only to the hosted profile. The self-hosted behavior does not change.

- `AppOptions.googleFetch` (required). It is the one transport for Gmail, Calendar and Drive requests. `createTenantContext` and `buildApp` throw without it, and `buildApp` gives the same transport to its token store (refresh and revocation). At run time this requirement does not depend on the guard. `check:hosted-imports` also refuses a read of the global `fetch` in the repo files of the hosted graph. It resolves names with the TypeScript type checker. A default `fetchImpl ?? fetch` or `googleFetch ?? fetch` (or a parameter with one of these names) passes only inside a reviewed declaration of `TRANSPORT_DEFAULT_DECLARATIONS`. The guard checks where a default sits, not what a caller passes. The script header lists what the guard does not check (packages, `eval`, values of type `any`, and some more).
- Hosted callers build the Google API classes only with `hostedCalendarApi`, `hostedDriveApi` and `hostedGmailAdapter`. Each one throws without `fetchImpl`. The hosted entry does not export the classes.
- `GoogleTokenInfo.generation` (optional on the port, REQUIRED in the hosted profile). It is an opaque ID of the current connection, such as the grant generation. Form: `GOOGLE_GENERATION`. Without it, the hosted Calendar, Drive and Gmail tools issue no request and no handle: they answer `not_available` with `NO_CONNECTION_ID_MESSAGE` (audit note `no_connection_id`). A pending request and a handle deliver only when the stored ID and the current ID are both present and equal.
- `GoogleTokenSource.classify(error)` (optional). It says what a failed `fresh()` means: `reconnect`, `temporary` or `not_current`. Only `reconnect` sets the shared `needs_reconnect`, which also turns off Calendar and Drive. Without it, the core counts `NeedsReconnectError`, `ScopeError` and `TokenRefusalError` (also by name) as `reconnect`, `NotCurrentError` and `AbortError` as `not_current`, and every other error as `temporary`. A temporary failure or a lost authority leaves the stored account status as it is.
- `GoogleTokenSource.peek(accountId, { signal })` (optional). It gives a token for a display read with no maintenance: no refresh, no status, no scope and no token write, and it stops at the signal. Without it, the hosted approval page shows the URIs only and makes no Google call.
- Calendar, Drive and Gmail operations of the hosted profile hold `format: HOSTED_OPERATION_FORMAT`. They store no upstream names. The pending operation and the question hold the calendar, file and folder URIs only. The account binding is the account id, its `created_at` and the connection ID. The delivery transaction checks the bound account, its connection, the connector scope and the rules of each item again (for Calendar also each event).
- Drive reads. A get or a read: after the download the file is read again. It must be the same file, not in the trash, with the same version (Drive must give one) and the same parents. Its folders are then walked again with no cached level. A list or a search: after the list read, each result is read again with `files.get`. It must fit its list entry in the same way: the same ID, not in the trash, the same version (Drive must give one) and the same direct parents. A result that does not fit is left out, and the page token is dropped. Its folders are then walked with no level cached from before the list read. A list also walks its target folder again. An error of a read again fails the call. The delivery transaction judges these current places. A change gives `not_available` (audit note `file_changed`), a deny, or a list without that result.
- The approval page (`GET /approvals/:id`) is read only. `ownerShow` reads the request with `PendingStore.peek`: a request that is due shows its open items as expired, and nothing is written. The page reads the names again at render time (the "Details" line) with the `peek()` token. It checks the connector access first. At the wait limit it stops the token wait, the Google reads and a retry wait. If the read fails, the page shows the URIs. The list page (`GET /approvals`) still applies a due expiry, as before.
- Gmail attachment handles. The locator holds `{ account, message, part, nth }` only (`HOSTED_EMAIL_LOCATOR_KEYS`), and the fetch refuses a row with any other key. The `type` column holds `HOSTED_EMAIL_TYPE; grant=<connection ID>; proof=<salt>.<sha256>` and, for a rule handle, `; fit=<purpose score>`. The proof is a salted hash of the message ID, the participant set, the key and size of each file part of the complete part list, and the index of the handle's part. The `size` column is null. A fetch reads the message once (format full). The rules judge that snapshot first, then the proof must fit it: a changed participant, part list, part size or position gives `not_available` before any bytes are read. The proof cannot see a change of the bytes of a part with the same ID and size (Gmail messages do not change). The rules judge the snapshot again right before every result, also a `too_large` one and after text extraction, together with the handle's agent and expiry. A rule handle decides the purpose again with its stored score and the threshold of the fetch context. The fetch audit holds no type, no size and no character count. `TenantPorts.attachments` is optional. It replaces the SQLite handle store.
- The Gmail audit entries name no participant. Each item is built from an allow list: the query item, `email:*`, an account scope, or a fixed category (`email://participant`, `email://participant-domain`, `email://label`, `email://resource`). The rule text is the decision kind and the rule source only. An address is never copied, also one that the URI grammar refuses. The generated Gmail queries are not stored, only their number for each account (`query_counts`). The agent's own arguments stay, as the purpose does. The pending Gmail operation binds the account by its `created_at` and connection ID, with no address.
- Drive content audit entries hold the agent's arguments and the content hash, with no byte length and no truncation flag.
- A request that no connector can read, and a withdrawal, get a fixed question in the audit entry and on the owner page (`HOSTED_UNREADABLE_QUESTION`, `HOSTED_WITHDRAWN_QUESTION`).
- The account check writes only the account ID and the status to the console in the hosted profile.
- Per-connector scope status. An email account whose Google sign-in does not allow Gmail gets the status `unavailable` with `GMAIL_SCOPE_MISSING`. Calendar and Drive stay available on the same sign-in.
- `src/hosted-entry.ts` exports the hosted factories, `AttachmentStore`, `HOSTED_EMAIL_TYPE`, `HOSTED_OPERATION_FORMAT`, `GOOGLE_GENERATION`, `NO_CONNECTION_ID_MESSAGE` and the types `GoogleTokenFailure` and `ReadOptions`.
- Proposed text for the hosted rule N6 (hosted docs/invariants.md): "An approval page view writes no row and no audit entry and stores no upstream value. In the hosted profile it reads the names of a Calendar or Drive request from Google for display only, with the owner's token from a read-only token operation, after an access check, within the wait limit, and it stops the reads at the deadline." The hosted N6 test ("a page view makes no fetch") must change with it.

## The guards

- `npm run check:hosted-imports` follows the import graph from `src/hosted-entry.ts`. It reaches `src/handlers/*.ts` and the SDK file `server/webStandardStreamableHttp.js`. It does not reach `src/http.ts`, `src/web/server.ts`, `src/web/assets.ts`, the old renderer paths or the local sign-in. The allow list did not grow.
- `npm run check:module-state` checks the same files.
- `test/scripts/hosted-handlers-guards.test.ts` proves that both guards reach the handler modules, and that a handler module with `node:http` or a top-level session table fails them.

## The self-hosted listener

`startHttp` in `src/http.ts` keeps its sessions mode and its Unix socket mode. It shares two small functions with the fetch handler (`authInfoOf` and `stillAuthorized` in `src/transports/principal.ts`). It does not offer the stateless mode. It still gives the SDK the original request, so `extra.requestInfo` there holds the request headers, as before.
