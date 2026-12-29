# Connect WhatsApp and Beeper to Hosted Warden

Hosted Warden cannot read WhatsApp or Beeper by itself. The bridge is a small program on your Mac. It reads these sources on your Mac and sends one answer for each approved request.

- Your Mac opens the connection. You open no port on your network.
- The bridge can only read. It cannot send, change or delete a message.
- Your rules and approvals in Hosted Warden apply to each request.
- You can pause the bridge or revoke this Mac at any time.

The bridge needs macOS and an awake Mac. For WhatsApp, it needs the WhatsApp desktop app, and it reads only the history that WhatsApp keeps on this Mac. For Beeper, see [Beeper](#beeper). You can use one of them or both.

## Set up

1. Install Warden on the Mac. See [install.md](install.md).
2. Set up the WhatsApp reader, and check it.

   ```sh
   warden setup --connect whatsapp
   warden whatsapp check
   ```

3. In Hosted Warden, open **Integrations**. Select **Connect** in the WhatsApp row, and create a token.
4. Pair this Mac. Paste the token when the command asks for it. The screen does not show the token.

   ```sh
   warden bridge pair
   ```

5. Start the bridge. Keep the terminal open.

   ```sh
   warden bridge start
   ```

Hosted Warden shows a token only once. If the token expired, create a new token.

Never put the token in a command. Other programs can read the arguments of a command, and the shell saves them. The `pair` command also reads the token from a pipe.

## Commands

| Command | Result |
|---|---|
| `warden bridge pair` | Pairs this Mac. `--label <name>` sets the name that Hosted Warden shows. The default is `Mac Studio`. |
| `warden bridge start` | Runs the bridge in this terminal. Press Ctrl+C to stop it. |
| `warden bridge beeper ...` | Connects Beeper on this Mac. See [Beeper](#beeper). |
| `warden bridge status` | Shows the state, the server, the reader, Beeper if it is connected, the last connection and the last error. `--json` gives JSON. |
| `warden bridge pause` | Stops all access. A new request gets no data. |
| `warden bridge resume` | Removes the pause. While `warden bridge disconnect` runs, the bridge stays paused. |
| `warden bridge disconnect` | Revokes this Mac in Hosted Warden, then removes the token from this Mac. |

Only one bridge process can run for each Warden folder.

## Pause

`warden bridge pause` works at once, also while a request runs. The bridge then discards the result of that request, also when you resume at once. The pause stays after a restart of the Mac. `warden bridge resume` ends it.

`WARDEN_BRIDGE_DISABLED=1` in the environment also pauses the bridge. `warden bridge resume` cannot remove this setting. Remove it from the environment, and start the bridge again.

## Limit the chats on this Mac

Rules in Hosted Warden decide what each agent can read. You can also set a limit on this Mac. Hosted Warden cannot change this limit.

Make the file `~/.config/warden/bridge/policy.json`. If you set `WARDEN_HOME`, use the `bridge` folder in that folder.

```json
{
  "version": 1,
  "whatsapp": {
    "allowChats": ["15551234567@s.whatsapp.net"],
    "denyChats": ["12025550123@g.us"]
  }
}
```

The file must belong to you, and only you can have access to it.

```sh
chmod 600 ~/.config/warden/bridge/policy.json
```

- Without the file, the bridge can read each chat that the reader shows.
- With `allowChats`, the bridge can read only these chats. An empty list blocks all chats.
- `denyChats` always wins.
- Use exact chat IDs. The file does not accept names.
- If the file has an error, the bridge blocks all chats of WhatsApp and Beeper until you correct it.

A change works at once. You do not have to start the bridge again.

The `beeper` part of this file is separate. See [Limit the Beeper chats](#limit-the-beeper-chats).

## Beeper

Beeper joins networks such as Telegram, Signal and Slack in one app. The bridge can read the chats in it.

- The bridge calls the local API of Beeper on this Mac. It does not use the MCP server of Beeper.
- It works with Beeper Desktop and with Beeper Server (the version without a window).
- It can only read text in existing chats. It cannot send, write a draft, open an attachment or start a chat.
- The Beeper token stays on this Mac. Hosted Warden never gets it.

### Set up Beeper

1. Install Beeper on this Mac, and sign in.
2. Turn on the API. In Beeper Desktop, open **Settings**, then **Integrations**.
3. In Beeper Desktop, make a token there. Read access is sufficient. Beeper Server has no page for this: use the session token that `beeper setup --server` gives.
4. Install Warden and run `warden setup`, if you did not do this before. WhatsApp is not necessary.
5. Connect Beeper. Paste the token when the command asks for it.

   ```sh
   warden bridge beeper connect
   warden bridge beeper connect --url http://127.0.0.1:24000   # another port
   ```

6. Choose the accounts that agents can read. Every account starts off.

   ```sh
   warden bridge beeper accounts                    # show the accounts
   warden bridge beeper accounts telegram signal    # choose by ID. This replaces the choice
   warden bridge beeper accounts --none             # turn all accounts off
   ```

7. Pair this Mac and start the bridge, as in [Set up](#set-up). If the bridge runs already, it connects again by itself.

The address must be `127.0.0.1`, `localhost` or `[::1]`. The default port is 23373.

You choose the person in an account, not only its ID. If the account gets another user in Beeper, the bridge reads nothing from it. Choose the account again to continue.

If you connect Beeper again, all accounts are off again.

### Limit the Beeper chats

Rules in Hosted Warden decide what each agent can read. You can also set a limit on this Mac, in the same `policy.json` file. Show the chat IDs first:

```sh
warden bridge beeper chats
warden bridge beeper chats lunch    # only names with this text
```

Then add `allowChats` or `denyChats` to the `beeper` part:

```json
{
  "version": 1,
  "beeper": {
    "accounts": [{ "id": "telegram", "user": "@me:beeper.local" }],
    "allowChats": ["beeper:chat:telegram:%21abc%3Abeeper.local"],
    "denyChats": ["beeper:chat:telegram:%21xyz%3Abeeper.local"]
  }
}
```

- `accounts` is your choice from `warden bridge beeper accounts`. Without it, the bridge reads no Beeper chat.
- With `allowChats`, the bridge can read only these chats of the chosen accounts. An empty list blocks all of them.
- `denyChats` always wins.
- The bridge reads the file again for each request and before each answer. If the Beeper part changes during a read, that read gives no data.

**The WhatsApp limits and the Beeper limits are independent.** If you block a chat in the `whatsapp` part, the same chat can still be read through a WhatsApp account in Beeper. Leave that account off in Beeper, or block the chat in the `beeper` part too. This is also true for the rules in Hosted Warden.

An earlier version of Warden does not know the `beeper` part and then blocks all chats. Before you go back to one, remove this part from the file.

### Beeper tools

| Tool | What it gives |
|---|---|
| `beeper_list_chats` | The chats, with the network, up to 10 participants and the time of the last activity |
| `beeper_search_messages` | The messages with the given words |
| `beeper_read_messages` | The messages of one chat, the newest page first |

- An answer shows only the number of attachments. It never has a draft, a preview or a file.
- Beeper can merge chats of one person from more than one network. The bridge does not show a merged chat.
- A chat that is off, blocked, merged or unknown gives the same error, so an agent does not learn which one it is.
- The text of one message is cut after 4000 characters. The answer says so.
- Beeper searches for whole words.
- One answer comes from at most 1000 found messages or 2500 chats, with the hidden ones. Results after that do not show, and the answer does not say so. Then use more exact words or a time range. An answer must be complete in 15 seconds.
- A cursor for the next page is encrypted. It works only for the same request, with the same accounts and limits. It names the next result, so new messages in a hidden chat do not move it. If that result is gone, the cursor gives an error. Then start again without a cursor.

### Remove Beeper

```sh
warden bridge beeper disconnect
```

This removes the token from this Mac and turns all accounts off. Your chat limits stay. Then remove the token in Beeper too.

`warden bridge disconnect` revokes this Mac in Hosted Warden. It keeps the Beeper token on this Mac for the next pair. `warden uninstall` does not remove the `bridge` folder, so run `warden bridge beeper disconnect` first.

### Versions

Hosted Warden and the bridge can have different versions. The bridge learns what the server supports before it says what it can serve.

1. The server names its providers in the header `warden-bridge-providers` of the WebSocket upgrade, for example `whatsapp/1,beeper/2`.
2. The bridge announces Beeper in `hello` only if the header names it, Beeper is connected and an account is on.
3. The bridge announces WhatsApp to every server. On a Mac without the WhatsApp reader, it does not announce WhatsApp after you connected Beeper one time.
4. With Beeper, the bridge also sends a random connection ID. The ID stays the same during a pause, an outage and a restart. It changes when you connect Beeper again, or when you choose an account after all accounts were off. So Hosted Warden sees each removal, also one from a time when the bridge did not run.
5. If nothing is left to serve, the bridge sends a `hello` without a provider to a server that supports Beeper. It then stays connected and gives no data.

| Mac | Server | Result |
|---|---|---|
| Earlier version | New | WhatsApp, as before. The Mac ignores the header. |
| New, no Beeper | Each one | WhatsApp, as before |
| New, WhatsApp and Beeper | Earlier version | WhatsApp only. Beeper starts at the first connection after the server gets its new version. |
| New, WhatsApp and Beeper | New | Both |
| New, only Beeper | Earlier version | No `hello`. The bridge tries again until the server supports Beeper. `pair` stops with a message. |

Deploy Hosted Warden first. Then release the Mac version that has Beeper.

## Rules for one chat

In Hosted Warden, a WhatsApp rule for one chat needs the exact chat ID, such as `15551234567@s.whatsapp.net`. The Rules page does not ask your Mac for names.

## Attachments

The largest WhatsApp file through the bridge is 512 KiB. A larger file returns `too_large`. When an agent asks for text, your Mac makes the text, and the file stays on your Mac. The text of a voice message needs the transcription setup on this Mac. See [reference.md](reference.md#voice-note-transcription).

## Problems

| What you see | What to do |
|---|---|
| `The WhatsApp reader is not available.` | Run `warden setup --connect whatsapp`, then `warden whatsapp check`. |
| `Beeper does not answer on this Mac.` | Open Beeper, and check that its API is on. |
| `This Mac has nothing to serve.` | Run `warden bridge beeper accounts`, and choose an account. If one is on, Hosted Warden does not support Beeper yet. |
| `This Mac is not paired.` | Run `warden bridge pair`. |
| `This Mac is paired already.` | To use a new token, run `warden bridge disconnect` first. |
| `Hosted Warden does not accept this token.` | The token expired, or somebody revoked it. Run `warden bridge disconnect`, then pair again with a new token. |
| `Another bridge process uses this device now.` | A second process uses the same token. Stop one of them. If you did not start it, revoke the device in Integrations. |
| `Hosted Warden needs a newer bridge.` | Install the current version of Warden. See [install.md](install.md). |
| The state is `offline` | Check that `warden bridge start` runs, the Mac is awake and the network works. The bridge connects again by itself. |

If you lose this Mac, revoke the device in Integrations at once.

`warden bridge disconnect` stops the access first, and `warden bridge resume` gives no access while the command runs. If the command stopped before its end, run `warden bridge resume` to use the bridge again, or run `warden bridge disconnect` again.

If Hosted Warden does not answer, `warden bridge disconnect` keeps the token, and the bridge stays paused until you run `warden bridge resume`. Run `warden bridge disconnect` again later, or revoke the device in Integrations. `warden bridge disconnect --local-only` removes only the token on this Mac. Caution: the token then stays valid until you revoke the device in Integrations.

## Files

All files are in the `bridge` folder of your Warden folder. Only your user can read them.

| File | Content |
|---|---|
| `device.json` | The server address, the device ID, the label and the token |
| `policy.json` | Your limits of the chats, if you made them, and the chosen Beeper accounts |
| `beeper.enc`, `beeper-key` | The address and the token of Beeper, encrypted, and the key |
| `paused` | The pause, while it is on |
| `disconnecting` | The pause of `warden bridge disconnect`. It stays after a disconnect that did not complete, until `warden bridge resume` |
| `pause-generation` | A random value that each pause changes. It shows the bridge a pause that is over. |
| `status.json` | The last state. It has no token, chat or message. |
| `daemon.lock` | The lock of the process that runs |

Do not copy `device.json` to another computer. Pair each Mac with its own token. Hosted Warden accepts one Mac at a time.

## Staging

For a test of the staging service, set the environment variable for each command.

```sh
WARDEN_BRIDGE_ENV=staging warden bridge pair --url https://staging.salvorsecurity.com
WARDEN_BRIDGE_ENV=staging warden bridge start
```

Without this variable, the bridge accepts only the production server.
