# Connect WhatsApp to Hosted Warden

Hosted Warden cannot read WhatsApp by itself. The bridge is a small program on your Mac. It reads WhatsApp on your Mac and sends one answer for each approved request.

- Your Mac opens the connection. You open no port on your network.
- The bridge can only read. It cannot send, change or delete a message.
- Your rules and approvals in Hosted Warden apply to each request.
- You can pause the bridge or revoke this Mac at any time.

The first version needs macOS, the WhatsApp desktop app and an awake Mac. It reads only the history that WhatsApp keeps on this Mac.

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
| `warden bridge status` | Shows the state, the server, the reader, the last connection and the last error. `--json` gives JSON. |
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
- If the file has an error, the bridge blocks all chats until you correct it.

A change works at once. You do not have to start the bridge again.

## Rules for one chat

In Hosted Warden, a WhatsApp rule for one chat needs the exact chat ID, such as `15551234567@s.whatsapp.net`. The Rules page does not ask your Mac for names.

## Attachments

The largest WhatsApp file through the bridge is 512 KiB. A larger file returns `too_large`. When an agent asks for text, your Mac makes the text, and the file stays on your Mac. The text of a voice message needs the transcription setup on this Mac. See [reference.md](reference.md#voice-note-transcription).

## Problems

| What you see | What to do |
|---|---|
| `The WhatsApp reader is not available.` | Run `warden setup --connect whatsapp`, then `warden whatsapp check`. |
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
| `policy.json` | Your limit of the chats, if you made it |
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
