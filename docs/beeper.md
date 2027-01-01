# Beeper

Warden can read your Beeper chats, write drafts, and send messages.
Beeper joins networks such as Telegram, Signal and Slack in one app.
This integration is only in self-hosted Warden. Hosted Warden does not have it.

Warden calls the local API of Beeper on the same machine. It does not use the MCP server of Beeper.
It works with Beeper Desktop and with Beeper Server (the version without a window).

## Before you start

1. Install Beeper on the machine that runs Warden, and sign in.
2. Turn on the API. In Beeper Desktop, open **Settings**, then **Integrations**.
3. In Beeper Desktop, make a token there that can read and write.

Beeper Server has no page to make a token. Use the session token that the Beeper CLI (`beeper setup --server`) gives when you sign in.
This session token can always read and write.

Drafts need Beeper 4.2.808 or later. Without a version number, Warden tries, and Beeper decides.

## Connect

In the web app:

1. Open **Integrations**. Click **Connect** in the Beeper row.
2. Paste the token. Keep the address, unless your Beeper uses another port.
3. Choose the accounts that agents can use. Click **Save accounts**.

In a terminal:

```sh
warden connect beeper
warden connect beeper --url http://127.0.0.1:24000   # another port
```

The command asks for the token and hides it. You can also pipe the token to the command.
Do not write the token as an argument. Warden refuses it there.

The address must be `127.0.0.1`, `localhost` or `[::1]`. Warden refuses every other host.
The default port is 23373. If you give a port, Warden uses that port, also port 80.

Warden stores the token in `~/.config/warden/beeper/`. The file is encrypted and has mode `0600`. Its key is a separate file in that folder.
The token never appears in a log, an error or the audit log.

## Choose the accounts

Every account starts off. No agent sees a Beeper tool until you choose an account.

```sh
warden beeper accounts                    # choose in a list
warden beeper accounts telegram signal    # choose by ID. This replaces the choice
warden beeper accounts --none             # turn all accounts off
```

If two accounts have the same network and user name, Warden also shows their IDs.
If you connect Beeper again, an old page with the account list cannot change the new choice. Open the list again.

You choose the person in an account, not only its ID. If the account gets another user in Beeper, Warden stops.
Its open requests, approvals and drafts do not work any more. Choose the accounts again to continue.
Your rules for the account stay. Check them before you choose it again.
If an account that you chose is gone from Beeper, a call that needs it gets nothing until it is back or you choose again.

Agents can read and write nothing from an account that is off. This also applies to search results.

Beeper can merge chats of one person from more than one network.
Warden does not show a merged chat, and it does not write to one.
A chat that is part of a merged chat can be read, but Warden refuses drafts and sends there.

## Tools

| Tool | What it does | Approval |
|---|---|---|
| `beeper_list_chats` | Lists chats, with their participants and the time of the last activity. | Your read rules |
| `beeper_search_messages` | Finds words in messages. | Your read rules |
| `beeper_read_messages` | Reads one page of one chat. | Your read rules |
| `beeper_create_draft` | Writes a new text draft in one chat. | Does not ask, unless you have [an Ask rule for drafts](#drafts) |
| `beeper_send_draft` | Sends a draft that Warden wrote. | Always asks you |
| `beeper_send_message` | Sends a text message in one chat. | Always asks you |

The approval of a list says what the agent gets. A participant without a name shows as a phone number, an email address or an ID.
The web app, the command line, an approval form in the app of the agent and an approval in the chat all say this.
Before you approve, the agent sees only these general words. It sees no name and no account.

A `next_cursor` works only for the same agent, the same search and the same accounts. For another search, the agent starts without a cursor.

## Rules

| Target | Covers |
|---|---|
| All Beeper chats (`beeper:*`) | Every chat of the accounts that you chose. |
| One Beeper account (`beeper:account:<account>`) | Every chat of that account. |
| One Beeper chat (`beeper:chat:<account>:<chat>`) | One chat. |

To make a rule for one chat, use **Always allow** on a request for a read or a draft.
You can also copy the chat target: open a request for the chat in **Activity**, then open **Details**.

- The web app shows the name of the chat and of the account, not the ID. Warden reads the names from Beeper for the page and does not store them.
- When two chats have the same name, or two accounts look the same, the rule also shows the kind of chat, the participants and the last activity.
- When Beeper gives only an ID for a person, the web app shows "Unknown person".
- When Beeper does not answer, or you did not choose the account, or the chat is merged, the page says that the name is unavailable.
- The default for reads is ask. A new draft needs no approval by default. See [Drafts](#drafts).
- A Deny rule at any level wins over every Allow rule.
- A Deny rule for reads also blocks drafts and sends.
- Warden checks the rules and the accounts again right before each write, and before it gives the results of a read.
- If a Deny rule applies when the agent asks for a read, it applies to that request until the end. This is true even if you delete the rule before or after you approve.
- If a Deny rule covers the whole request when you approve it, the request is denied. It stays denied if you delete the rule later.
- If you add a Deny rule for one chat or account while a search or a list waits, and then approve it, the request is denied too. The agent can ask again. The new request leaves out that chat or account.
- A search or a list does not count results from a denied chat, and it does not tell the agent about them.
- If you delete a Deny rule for reads, the page warns you about the Allow rules for drafts that start to work again.
- An Allow rule for drafts works only on one exact chat, with the action **Adding**. The Rules page then shows it as **Writing drafts**. You need one only when an Ask rule for drafts on the account or on all of Beeper also covers the chat.
- No rule can allow a send. Warden refuses such a rule.

## Drafts

- A new draft needs no approval. Warden sends nothing, and only you see the draft. The audit log records it.
- Warden asks you before a new draft in these cases:
  - An Ask rule for drafts covers the chat. Its action is **Adding**. It is on the chat, its account or all of Beeper, for the agent or for any agent.
  - The purpose of the agent does not fit, or Warden cannot check it.
- An Ask rule for any kind of request does not ask before a new draft. The **Ask me** choice under **Default rules** is such a rule.
- A Deny rule for drafts, for reads or for any kind of request blocks the draft.
- Warden writes a draft only when the chat has no draft. It never overwrites one.
- Warden changes only the draft. It never changes another setting of the chat.
- Warden keeps a fingerprint (SHA-256) of the draft, not its text. It uses the fingerprint to check the draft before a send.
- A `draft_id` ends in each of these cases, and it never becomes valid again:
  - Warden opens the chat and finds the draft changed or removed. This also counts when Warden opens the chat for a read, before or after you approve it.
  - Warden starts to write a later draft in that chat, also when Beeper refuses the later one.
  - You connect Beeper again, or the account gets another user.

## Sends

- Only you can approve a send: in the web app or with `warden approval`. Gmail sends work the same way.
- A draft that needs your approval, or a send, waits only a short time for your answer, and the agent's own app shows no approval form for it. See [Approve a request](reference.md#approve-a-request).
- If the agent repeats the same draft or send while its request still waits, it gets the same request. The request still ends at its first time.
- An agent with chat approval cannot approve a send or a draft with `approve_request`. It can only pass on a denial.
- The approval shows the account, the chat, all its participants and the exact text. The web app also shows the chat type and the last activity.
- The name is sometimes not enough: another chat of the account has the same name, the chat has no name, or Beeper cannot tell. Then the web app tells you to check the details, and it tells you when another chat can have the same details. The command line shows the chat ID, and so does the approval form of the agent's app for a read.
- If Beeper does not give the full list of participants, Warden sends nothing.
- Warden sends the text that you approved. It never sends the text that is in the text box of Beeper at that moment.
- A request ends after 1 hour without an answer. An approval ends after 15 minutes if the agent does not use it.
- If the draft changed or is gone, `beeper_send_draft` sends nothing.
- If the participants changed after the request, Warden sends nothing.
- Beeper has no call that checks a chat and sends in one step. Warden cannot see a change that you make in the last moment before the send, such as an edit of the draft.

**The draft can stay in Beeper after a send.** Warden does not clear it. Clear it in Beeper, or you can send the text two times.

### When the result is not known

The connection can stop in the middle of a send, or Beeper can answer without a message ID. Then Warden does not know if Beeper sent the message.
Warden never tries that send again. It also blocks new sends to that chat until you answer.

1. Run `warden beeper status`. It shows the open send and its ID.
2. Look at the chat in Beeper.
3. Run `warden beeper resolve <id> --sent` or `warden beeper resolve <id> --not-sent`.

## What Warden keeps

While a request is open, Warden stores its text in its database.
When the request ends, Warden clears the text, the search words and the names.
If another version of Warden stored a request and this version cannot read it, you can only deny it. When it ends, Warden clears all its stored content.
The audit log keeps the tool, the account ID, the chat ID, the length and the fingerprint.
Warden also keeps the purpose and the task ID that the agent gave. They stay in the request and in the audit log after the request ends.

SQLite can keep cleared text in an unused part of the database file for some time. An older backup also keeps what it had.

## Disconnect

Use **Disconnect** in the `...` menu of the Beeper row, or run `warden beeper disconnect`.

Warden deletes its token and every Allow rule for Beeper, also the rules from approval cards. Deny and Ask rules stay.
Warden also ends each open Beeper request and clears its text.
A disconnected connection stays disconnected, also when a power loss or a disk failure brings its files back.
Only the database that started a connection can use, replace or end it. If `db_path` in your config is relative, the command line and the service can open different databases. Write the full path.

You cannot save an Allow rule for Beeper while it is not connected. You can save a Deny or Ask rule at any time.
A page or an approval request from before you disconnect or connect Beeper cannot create an Allow rule either. Open the Rules page again and add the rule there.
When you connect Beeper, Warden first deletes any Allow rule that an earlier connection left.

Then remove the token in Beeper too.

## Limits

- Text only. Warden does not read or send attachments. It shows only their number.
- Existing chats only. Warden cannot start a chat.
- Beeper reads Markdown in a text. A message with `*` or `_` can look different in the chat.
- Beeper searches for whole words.
- One answer comes from at most 1000 found messages or 2500 chats, with the hidden ones. Warden does not tell the agent when it stops there. Use narrower words, one chat or a time range.
- Some characters are not visible, such as a zero-width space. Warden refuses a text with such a character.
- Beeper must run while an agent uses it. `warden doctor beeper` shows the state of the connection in Warden.
