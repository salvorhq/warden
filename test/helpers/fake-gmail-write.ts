/** A fictional mailbox behind a mocked fetch. It makes no network call and holds synthetic data only. */
export interface StoredMail {
  id: string; threadId: string; labelIds: string[]; snippet: string; internalDate?: string;
  payload: { partId?: string; mimeType: string; filename?: string; headers: Array<{ name: string; value: string }>; body: { size: number; data?: string; attachmentId?: string }; parts?: unknown[] };
}
export interface GmailCallRecord { method: string; path: string; body: Record<string, unknown> | null; token: string | null }

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");

export function mail(id: string, headers: Record<string, string>, text: string, over: Partial<StoredMail> = {}): StoredMail {
  return {
    id, threadId: `t-${id}`, labelIds: ["INBOX", "UNREAD"], snippet: text.slice(0, 80),
    payload: { partId: "", mimeType: "text/plain", filename: "", headers: Object.entries(headers).map(([name, value]) => ({ name, value })), body: { size: Buffer.byteLength(text), data: b64(text) } },
    ...over,
  };
}

/** Reads a raw RFC 5322 message that Warden made: unfolded headers and the decoded body. */
export function parseRaw(raw: string): { headers: Record<string, string>; body: string; source: string } {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error("raw is not base64url");
  const source = Buffer.from(raw, "base64url").toString("utf8");
  const split = source.indexOf("\r\n\r\n");
  const headers: Record<string, string> = {};
  for (const line of source.slice(0, split).replace(/\r\n[ \t]/g, " ").split("\r\n")) {
    const at = line.indexOf(":");
    const name = line.slice(0, at);
    if (name in headers) throw new Error(`duplicate header ${name}`);
    headers[name] = line.slice(at + 1).trim().replace(/\?= =\?/g, "?==?").replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_m, word: string) => Buffer.from(word, "base64").toString("utf8"));
  }
  return { headers, body: Buffer.from(source.slice(split + 4), "base64").toString("utf8").replace(/\r\n/g, "\n"), source };
}

/** The whole message as RFC 5322 bytes, as Gmail gives it with format=raw. The parts of a multipart come in their order. */
export function rawOf(m: StoredMail): string {
  type P = StoredMail["payload"];
  const block = (part: P, path: string): string => {
    const multipart = part.mimeType.startsWith("multipart/");
    const own = part.headers ?? [];
    const boundary = `b${path}x`;
    const type = own.some((h) => h.name.toLowerCase() === "content-type") ? [] : [`Content-Type: ${part.mimeType}${multipart ? `; boundary="${boundary}"` : ""}${part.filename ? `; name="${part.filename}"` : ""}`];
    const head = [...own.map((h) => `${h.name}: ${h.value}`), ...type, ...(multipart || own.some((h) => h.name.toLowerCase() === "content-transfer-encoding") ? [] : ["Content-Transfer-Encoding: base64"])];
    if (multipart) return `${head.join("\r\n")}\r\n\r\n${((part.parts ?? []) as P[]).map((child, i) => `--${boundary}\r\n${block(child, `${path}_${i}`)}\r\n`).join("")}--${boundary}--\r\n`;
    // The bytes of an attachment without data are zeros of its size.
    const bytes = part.body?.data ? Buffer.from(part.body.data, "base64url") : Buffer.alloc(part.body?.attachmentId ? part.body.size : 0);
    return `${head.join("\r\n")}\r\n\r\n${bytes.toString("base64")}\r\n`;
  };
  return b64(block(m.payload, ""));
}

/** The reverse of rawOf: the parts, the headers and the bodies that the raw message holds. A sent message comes from these bytes only. */
export function payloadOf(raw: string): StoredMail["payload"] {
  const read = (source: string, partId: string): StoredMail["payload"] => {
    const split = source.indexOf("\r\n\r\n");
    const headers = source.slice(0, split).replace(/\r\n(?=[ \t])/g, "").split("\r\n").map((line) => ({ name: line.slice(0, line.indexOf(":")), value: line.slice(line.indexOf(":") + 1).trim() }));
    const type = headers.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "text/plain";
    const disposition = headers.find((h) => h.name.toLowerCase() === "content-disposition")?.value ?? "";
    const filename = /filename="?([^";]+)/.exec(disposition)?.[1] ?? /[; ]name="([^"]*)"/.exec(type)?.[1] ?? "";
    const base = { partId, mimeType: type.split(";")[0]!.trim(), filename, headers };
    const content = source.slice(split + 4);
    if (base.mimeType.startsWith("multipart/")) {
      const boundary = /boundary="([^"]*)"/.exec(type)![1]!;
      const parts = content.split(`--${boundary}--`)[0]!.split(`--${boundary}\r\n`).slice(1).map((part, i) => read(part, partId ? `${partId}.${i}` : String(i)));
      return { ...base, body: { size: 0 }, parts };
    }
    const bytes = Buffer.from(content, "base64");
    return { ...base, body: { size: bytes.length, data: bytes.toString("base64url") } };
  };
  return read(Buffer.from(raw, "base64url").toString("utf8"), "");
}

export class FakeMailbox {
  messages = new Map<string, StoredMail>();
  drafts = new Map<string, StoredMail>();
  labels = [
    { id: "INBOX", name: "INBOX", type: "system" }, { id: "TRASH", name: "TRASH", type: "system" }, { id: "SPAM", name: "SPAM", type: "system" },
    { id: "Label_1", name: "Fictional Project", type: "user" },
  ];
  calls: GmailCallRecord[] = [];
  /** The search text of each message list. */
  searches: string[] = [];
  /** The draft IDs that the list of drafts leaves out. */
  unlisted = new Set<string>();
  /** The answer for format=raw of a draft, when it is not the one of the stored draft. */
  rawDrafts = new Map<string, string>();
  /** The answers for the next writes: an HTTP status, or "lost" for a change that Gmail made with a lost answer. */
  nextWrite: Array<number | "lost" | "invalid" | Response> = [];
  /** A draft that the next new draft becomes: Gmail stores the bytes of this one, under its own IDs. */
  storeAs: string | undefined;
  /** The answers for the next reads, before the stored mail counts again. */
  nextRead: Response[] = [];
  /** Changes each message of an answer with format=metadata, such as one without headers. */
  metadata: ((m: { id: string; payload?: { headers?: unknown[] } }) => void) | undefined;
  /** The exact bytes of each draft that Gmail sent. */
  sentRaw: string[] = [];
  /** Runs right before each request is answered. */
  before: ((call: GmailCallRecord) => void | Promise<void>) | undefined;
  private next = 1;

  constructor() {
    const headers = { From: "Kim Sample <kim@partner.example>", To: "alex@salvor.example", Cc: "Sam Example <sam@partner.example>", Subject: "Fictional budget",
      Date: "Thu, 15 Oct 2026 10:00:00 +0000", "Message-ID": "<orig-1@partner.example>", References: "<root-1@partner.example>" };
    this.messages.set("msg1", mail("msg1", headers, "Can you send the fictional numbers?", { threadId: "thr1" }));
    this.drafts.set("dr1", mail("dm1", { From: "alex@salvor.example", To: "Kim Sample <kim@partner.example>", Cc: "sam@partner.example", Bcc: "hidden@third.example", Subject: "Draft subject" },
      "Line one of the draft.\nLine two of the draft.", { threadId: "thr2", labelIds: ["DRAFT"] }));
  }

  get writes(): GmailCallRecord[] { return this.calls.filter((call) => call.method !== "GET"); }
  /** Requests that reach other people. */
  get sends(): GmailCallRecord[] { return this.writes.filter((call) => call.path.endsWith("/send")); }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const at = url.pathname.indexOf("/users/me");
    if (at < 0) throw new Error(`no network call in this test: ${url.host}${url.pathname}`);
    const path = url.pathname.slice(at + "/users/me".length);
    const method = init?.method ?? "GET";
    const call: GmailCallRecord = { method, path, body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null, token: new Headers(init?.headers).get("authorization") };
    this.calls.push(call);
    await this.before?.(call);
    if (method === "GET") {
      const answer = this.nextRead.shift() ?? this.read(path, url.searchParams.get("format"), url.searchParams);
      if (!this.metadata || !answer.ok || url.searchParams.get("format") !== "metadata") return answer;
      const json = structuredClone(await answer.json()) as { id: string; messages?: Array<{ id: string }> };
      for (const m of json.messages ?? [json]) this.metadata(m);
      return Response.json(json);
    }
    const mode = this.nextWrite.shift();
    if (mode instanceof Response) return mode;
    if (typeof mode === "number") return Response.json({ error: { code: mode } }, { status: mode });
    const answer = this.write(method, path, call.body);
    if (mode === "lost") throw new TypeError("fetch failed");
    return mode === "invalid" ? Response.json({ unexpected: true }) : answer;
  };

  private read(path: string, format: string | null, params: URLSearchParams): Response {
    const [, kind, id] = path.split("/");
    if (kind === "labels") return Response.json({ labels: this.labels });
    const max = Number(params.get("maxResults") ?? 100); const from = Number(params.get("pageToken") ?? 0);
    const more = (all: unknown[]) => from + max < all.length ? { nextPageToken: String(from + max) } : {};
    if (kind === "drafts" && !id) {
      const all = [...this.drafts].filter(([each]) => !this.unlisted.has(each)).map(([each, m]) => ({ id: each, message: { id: m.id, threadId: m.threadId } }));
      return Response.json(all.length ? { drafts: all.slice(from, from + max), ...more(all) } : { resultSizeEstimate: 0 });
    }
    // The search for a Message-ID. As Gmail: Spam and Trash count only with includeSpamTrash.
    if (kind === "messages" && !id) {
      const q = params.get("q") ?? ""; this.searches.push(q);
      const wanted = `<${q.replace(/^rfc822msgid:/, "")}>`;
      const all = [...this.messages.values(), ...this.drafts.values()].filter((m) => m.payload?.headers?.some((h) => h.name.toLowerCase() === "message-id" && h.value.includes(wanted))
        && (params.get("includeSpamTrash") === "true" || !m.labelIds?.some((l) => l === "SPAM" || l === "TRASH")));
      return Response.json(all.length ? { messages: all.slice(from, from + max).map((m) => ({ id: m.id, threadId: m.threadId })), ...more(all) } : { resultSizeEstimate: 0 });
    }
    // As Gmail: a draft is also a message, with a message ID of its own.
    const found = kind === "drafts" ? this.drafts.get(id!) : this.messages.get(id!) ?? [...this.drafts.values()].find((m) => m.id === id);
    // A search of the email reads. The fake finds each thread, so Warden itself must hold back what the agent must not see.
    if (kind === "threads" && !id) {
      const all = [...new Set([...this.messages.values(), ...this.drafts.values()].map((m) => m.threadId))].map((each) => ({ id: each }));
      return Response.json({ threads: all.slice(from, from + max), ...more(all) });
    }
    if (kind === "threads") {
      const messages = [...this.messages.values(), ...this.drafts.values()].filter((m) => m.threadId === id)
        .map((m) => ({ id: m.id, threadId: m.threadId, labelIds: m.labelIds, ...(m.internalDate ? { internalDate: m.internalDate } : {}), ...(m.payload ? { payload: { mimeType: m.payload.mimeType, headers: m.payload.headers } } : {}) }));
      return messages.length ? Response.json({ id, messages }) : Response.json({}, { status: 404 });
    }
    if (!found) return Response.json({}, { status: 404 });
    if (kind === "drafts" && format === "raw") return Response.json({ id, message: { id: found.id, threadId: found.threadId, raw: this.rawDrafts.get(id!) ?? rawOf(found) } });
    return Response.json(kind === "drafts" ? { id, message: found } : found);
  }
  private save(raw: string, threadId: string | undefined, labelIds: string[]): StoredMail {
    const parsed = parseRaw(raw);
    const n = this.next++;
    return mail(`new${n}`, parsed.headers, parsed.body, { threadId: threadId ?? `newthr${n}`, labelIds });
  }
  private write(method: string, path: string, body: Record<string, unknown> | null): Response {
    const [, kind, id, action] = path.split("/");
    const message = body?.message as { raw: string; threadId?: string } | undefined;
    if (method === "POST" && path === "/messages/send") {
      const m = this.save(body!.raw as string, body!.threadId as string | undefined, ["SENT"]);
      // Gmail gives each sent message a Message-ID.
      m.payload.headers.push({ name: "Message-ID", value: `<${m.id}@mail.example>` });
      this.messages.set(m.id, m);
      return Response.json({ id: m.id, threadId: m.threadId, labelIds: m.labelIds });
    }
    if (method === "POST" && path === "/drafts/send") {
      const draft = this.drafts.get(body!.id as string);
      if (!draft) return Response.json({}, { status: 404 });
      this.drafts.delete(body!.id as string);
      // As Gmail: the content of the request replaces the draft. With the ID alone, the draft goes out as it is now.
      const raw = message?.raw ?? rawOf(draft);
      this.sentRaw.push(raw);
      // Gmail makes a new message with a new ID. The message ID of the draft is gone.
      const id = `sent${this.next++}`;
      const threadId = message?.threadId ?? draft.threadId;
      this.messages.set(id, { id, threadId, labelIds: ["SENT"], snippet: "", payload: payloadOf(raw) });
      return Response.json({ id, threadId, labelIds: ["SENT"] });
    }
    if (method === "POST" && path === "/drafts" && this.storeAs !== undefined) {
      const m = this.drafts.get(this.storeAs)!;
      return Response.json({ id: this.storeAs, message: { id: m.id, threadId: m.threadId, labelIds: m.labelIds } });
    }
    if (method === "POST" && path === "/drafts" || method === "PUT" && kind === "drafts" && this.drafts.has(id!)) {
      const m = this.save(message!.raw, message!.threadId, ["DRAFT"]);
      const draftId = id ?? `newdraft${this.next}`;
      this.drafts.set(draftId, m);
      return Response.json({ id: draftId, message: { id: m.id, threadId: m.threadId, labelIds: m.labelIds } });
    }
    if (method === "DELETE" && kind === "drafts" && this.drafts.delete(id!)) return new Response(null, { status: 204 });
    const target = kind === "messages" ? this.messages.get(id!) : undefined;
    if (method === "POST" && target && action === "modify") {
      const add = body!.addLabelIds as string[]; const remove = body!.removeLabelIds as string[];
      target.labelIds = [...new Set([...target.labelIds.filter((l) => !remove.includes(l)), ...add])];
      return Response.json({ id: target.id, threadId: target.threadId, labelIds: target.labelIds });
    }
    if (method === "POST" && target && action === "trash") {
      target.labelIds = ["TRASH"];
      return Response.json({ id: target.id, threadId: target.threadId, labelIds: target.labelIds });
    }
    throw new Error(`the write tools must not call ${method} ${path}`);
  }
}
