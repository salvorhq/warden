# Connect WhatsApp and Beeper to Hosted Warden

Hosted Warden cannot read WhatsApp or Beeper by itself. The bridge is a small program on your Mac. It reads these sources on your Mac and sends one answer for each approved request.

- Your Mac opens the connection. You open no port on your network.
- For WhatsApp, the bridge can only read. For Beeper, it can also write a draft and send a message that you approved, but only after you turn this on. See [Beeper drafts and sends](#beeper-drafts-and-sends). It cannot change or delete a message.
- Your rules and approvals in Hosted Warden apply to each request.
- You can pause the bridge or revoke this Mac at any time.

The bridge needs macOS and an awake Mac. For WhatsApp, it needs the WhatsApp desktop app, and it reads only the history that WhatsApp keeps on this Mac. For Beeper, see [Beeper](#beeper). You can use one of them or both.

## Set up

1. Install Warden on the Mac. See [install.md](install.md).
2. Turn on the WhatsApp reader, and check it.

   ```sh
   warden whatsapp enable
   warden whatsapp check
   ```

3. In Hosted Warden, open **Integrations**. Select **Connect** in the WhatsApp row, and create a token.
4. Pair this Mac. Paste the token when the command asks for it. The screen does not show the token.

   ```sh
   warden bridge pair
   ```

   The command then starts the bridge in the background, and waits until it is ready. You can close the terminal.

5. Check the bridge.

   ```sh
   warden bridge status
   ```

Hosted Warden shows a token only once. If the token expired, create a new token.

Never put the token in a command. Other programs can read the arguments of a command, and the shell saves them. The `pair` command also reads the token from a pipe.

## Commands

| Command | Result |
|---|---|
| `warden bridge pair` | Pairs this Mac, then installs and starts the background service. `--label <name>` sets the name that Hosted Warden shows. The default is `Mac Studio`. |
| `warden bridge start` | Runs the bridge in this terminal, without the background service. Press Ctrl+C to stop it. |
| `warden bridge beeper ...` | Connects Beeper on this Mac. See [Beeper](#beeper). |
| `warden bridge status` | Shows the state, the server, the reader, Beeper if it is connected, the last connection and the last error. `--json` gives JSON. |
| `warden bridge pause` | Stops all access. A new request gets no data. |
| `warden bridge resume` | Removes the pause. While `warden bridge disconnect` runs, the bridge stays paused. |
| `warden bridge disconnect` | Stops the background service, revokes this Mac in Hosted Warden, removes the service, then removes the token and the local status from this Mac. `--local-only` does not revoke the token in Hosted Warden. |

Only one bridge process can run for each Warden folder.

## The background service

On macOS, `warden bridge pair` installs a launch agent with the name `dev.warden.bridge`. If you set `WARDEN_SERVICE_PREFIX`, the name is `<prefix>.bridge`.

- The service starts at once. After a restart of the Mac, it starts again when you log in.
- If the bridge process fails, macOS starts it again after about 10 seconds.
- `warden bridge pause`, `warden bridge resume` and `warden bridge status` work with the service.
- `warden service status`, `start`, `stop` and `restart` include the bridge. They also work on a Mac that has only the bridge. `warden service start` can start the bridge only when macOS has the service loaded or when the service file exists. If both are absent, run `warden bridge start`. `warden update` restarts a bridge that runs.
- If Hosted Warden needs a newer bridge, the service stops. Run `warden update`, then `warden service start`.
- If a start cannot repair the problem, such as a damaged file or a wrong file mode, the service stops. Read the log, correct the problem, then run `warden service start`.
- Before the service connects, it writes a small test file in the `bridge` folder, and then removes it. If this fails, for example on a full disk, the service stops and does not connect. The pair and the service file stay. Correct the problem, then run `warden service start`. The next login also starts the service, and it does the check again. `warden bridge start` in a terminal does not do this check. If Warden cannot even make its lock files on a full disk, the service also does not connect. macOS then starts it again after about 10 seconds, as after other errors that can pass.
- `warden bridge disconnect` stops the service and removes it. `warden uninstall` also removes it. Both use the name that the pair recorded, also when `WARDEN_SERVICE_PREFIX` is different now. They then say so. `warden service` uses the prefix of your terminal. If Warden cannot confirm that the service and the bridge process stopped, `warden uninstall` keeps your data and the program. Correct the problem, then run it again. It also keeps the program while a file with the bridge token can still be on this Mac, except with `--keep-data`. If `WARDEN_HOME` is a symbolic link, `warden uninstall` removes only the link. The target folder stays, and it can still hold the token. Run `warden bridge disconnect` before you uninstall.
- If you revoke this Mac in Hosted Warden, the service stops and removes itself. Warden also saves the revocation on this Mac, so a service file that stayed does not connect after a restart. Only a confirmed revocation removes the service. If Warden cannot read the saved revocation, the bridge does not connect, and the service and the pair stay. If Warden cannot save it, for example on a full disk, it removes the token instead.
- If another process uses the same device, the service stops. Warden saves this on the Mac, so the service does not connect again by itself, also not at the next login. Stop the other process, then run `warden service start`. `warden bridge start` also connects again. If Warden cannot save it, for example after a disk error, Warden removes the service file instead, and the next login does not start the service. The pair stays. While macOS still has the service loaded, `warden service start` can start it. After you log out or unload the service, it cannot. Then run `warden bridge start`. To install the service again, run `warden bridge disconnect`, then pair again with a new token. If Warden cannot remove the service file either, the log has a caution with the path. Delete that file.
- If Hosted Warden revokes or replaces this Mac while `warden bridge pair` runs, the command installs no service. Run `warden bridge disconnect`, then pair again with a new token.

If Warden can neither save the revocation nor remove the token, the log has a caution. The service still stops, but a service file that stayed can start it at the next login. It can then try to connect. Hosted Warden refuses a token that you revoked. To make sure that the service stopped, do these steps.

1. Run `launchctl print gui/$(id -u)/dev.warden.bridge`. A service that is gone gives `Could not find service`.
2. Make sure that the file `~/Library/LaunchAgents/dev.warden.bridge.plist` does not exist.
3. If one of them is still there, correct the problem in the caution. Then run `warden bridge disconnect`.

Caution: if a disk or file error does not go away, Warden can fail to save a revocation or a replacement, and also fail to remove the service file. Warden then prints a caution. For the service, the caution is in the log. While the `bridge` folder refuses the test file, the service does not connect at a login.

This check has a limit. It shows only that a write is possible at the start of the service. If the disk works at the start, fails during the revocation or the replacement, and works again at a later start, the check passes. Nothing on this Mac then shows the revocation or the replacement, so the bridge can try to connect again. Hosted Warden refuses a token that you revoked. After a replacement, the bridge can take the connection from the other process. This can occur again only if Warden again fails to save the record and to remove the service file. To prevent it, run `warden bridge disconnect` or delete the service file when you see the caution.

The service file is `~/Library/LaunchAgents/dev.warden.bridge.plist`. It does not hold the token. The log is `logs/dev.warden.bridge.log` in your Warden folder. The log has no token, chat or message.

If the service of another Warden folder has the same name, `warden bridge pair` does not change it. The Mac is then paired, but it has no service of its own. Run `warden bridge start` and keep the terminal open. To have a second service, set `WARDEN_SERVICE_PREFIX` before you pair.

To run the bridge in a terminal, stop your own service first. If this Warden folder has no bridge service, skip the first command. That command can stop the service of another Warden folder.

```sh
launchctl bootout gui/$(id -u)/dev.warden.bridge
warden bridge start
```

If you set `WARDEN_SERVICE_PREFIX`, use your prefix in place of `dev.warden`. For the prefix `example.second`, the first command is `launchctl bootout gui/$(id -u)/example.second.bridge`.

To see which Warden folder owns the service, run `launchctl print gui/$(id -u)/dev.warden.bridge`, and read `WARDEN_HOME` in the output. If the output has no service, skip the `bootout` command.

If you paired this Mac before Warden had the service, run `warden bridge disconnect`, then pair again with a new token.

## Pause

`warden bridge pause` works at once, also while a request runs. The bridge then discards the result of that request, also when you resume at once. The pause stays after a restart of the Mac. `warden bridge resume` ends it.

`WARDEN_BRIDGE_DISABLED=1` in the environment of a bridge process also pauses that process. `warden bridge resume` cannot remove this setting. Remove it from the environment, and start the bridge again.

The background service does not read the environment of your terminal, so use `warden bridge pause` for the service. When the variable is set only in your terminal, `warden bridge resume` lets the service connect again. `warden bridge status` shows the state of the process that runs, and says where the variable is set. If a process runs but Warden cannot verify its state, the status is `unknown`. It is also `unknown` when Warden cannot read the saved status or one of the pause files, or when the saved state does not agree with a pause of Hosted Warden. An `unknown` state does not confirm that access stopped. To stop access, run `warden bridge pause`.

Hosted Warden can also pause the bridge. The status is then `paused`, and `warden bridge resume` ends that pause too.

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
- It works only with text in existing chats. It cannot open an attachment or start a chat.
- It can write a draft and send a message only if you turn the writes on, on this Mac, and Hosted Warden supports this. See [Beeper drafts and sends](#beeper-drafts-and-sends).
- The Beeper token stays on this Mac. Hosted Warden never gets it.

### Set up Beeper

1. Install Beeper on this Mac, and sign in.
2. Turn on the API. In Beeper Desktop, open **Settings**, then **Integrations**.
3. In Beeper Desktop, make a token there. Read access is sufficient for reads. Drafts and sends need a token that can read and write. Beeper Server has no page for this: use the session token that `beeper setup --server` gives.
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

7. Pair this Mac, as in [Set up](#set-up). The command also starts the bridge. If the bridge runs already, it connects again by itself.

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

- An answer shows only the number of attachments. It never has the text of a draft, a preview or a file.
- Beeper can merge chats of one person from more than one network. The bridge does not show a merged chat.
- A chat that is off, blocked, merged or unknown gives the same error, so an agent does not learn which one it is.
- The text of one message is cut after 4000 characters. The answer says so.
- Beeper searches for whole words.
- One answer comes from at most 1000 found messages or 2500 chats, with the hidden ones. Results after that do not show, and the answer does not say so. Then use more exact words or a time range. An answer must be complete in 15 seconds.
- A cursor for the next page is encrypted. It works only for the same request, with the same accounts and limits. It names the next result, so new messages in a hidden chat do not move it. If that result is gone, the cursor gives an error. Then start again without a cursor.

### Beeper drafts and sends

| Tool | What it does | Approval |
|---|---|---|
| `beeper_create_draft` | Writes a new text draft in one chat | Your rules in Hosted Warden |
| `beeper_send_draft` | Sends the text of a draft that Warden wrote | Always yours |
| `beeper_send_message` | Sends a text message in one chat | Always yours |

#### Turn the writes on

Your Mac refuses every draft and every send until you turn the writes on. This is also true when the Beeper token can write. Reads do not need this switch.

```sh
warden bridge beeper writes on
warden bridge beeper writes off
warden bridge beeper writes status
```

- A change works at once. You do not have to start the bridge again. `warden bridge status` also shows the switch.
- When you change the switch, the bridge immediately refuses new writes on the current connection.
- The switch cannot cancel a write that the bridge already sent to Beeper. The bridge keeps the connection open until each active write returns a result or times out. If a write times out, the bridge records the result as unknown and never retries the write.
- The bridge sends the results to Hosted Warden before it reconnects to announce the new capabilities. This also applies when the server offers only `beeper/3`.
- Each write also reads the switch on this Mac. A write that arrives while the writes are off gives an error, and the bridge does not call Beeper. It does not keep the write, so nothing is sent when you turn the writes on later.
- A refused write does not use its approval. If you turn the writes on before the approval ends, Hosted Warden can ask for that write again. The bridge then does all the checks below.
- If you turn the writes off in the last moment before a write, the bridge does not write, but the approval can count as used.
- `warden bridge beeper disconnect` and `warden bridge beeper connect` turn the writes off.

The switch is the file `beeper-local-writes.json` in the `bridge` folder, with mode 0600. Without the file, or if the file is damaged or open to others, the writes are off. The switch is not in `policy.json`, because an earlier version of Warden blocks all chats when that file has an unknown field. An earlier version ignores the separate file and can only read. If you uninstall with an earlier version, delete this file yourself.

#### The checks before each write

Your Mac does not rely on the checks of Hosted Warden. Before each write, it checks these things itself:

1. The request has an approval that is not expired. The end time is strict: the approval ends at that exact time by the clock of your Mac, with no tolerance. A send needs your own approval. A new draft can have a grant of your draft rules instead.
2. The approval has a SHA-256 hash of the exact write: the operation, the chat, the text, the participants and the draft. The Mac computes the hash again.
3. Nobody used the approval or the request ID before.
4. The local limits permit the chat, and the account still has the person that you chose.
5. The chat is not merged and not a part of a merged chat, and you can write in it.
6. For a draft: the chat has no draft right before the write. If there is one, the bridge writes nothing.
7. For a send: Beeper gives the full list of participants, and they are the ones that you approved.
8. For the send of a draft: the draft is still there and did not change.

- The bridge sends the text that you approved. It never sends the text that is in Beeper at that moment.
- The draft stays in Beeper after a send. Clear it there, or you can send the text two times.
- One approval is one attempt. The bridge saves its use on the disk before it calls Beeper, so the approval does not work again after a restart.
- The bridge never tries a send again. If the connection to Beeper stops during a send, the result is `SEND_OUTCOME_UNKNOWN`. Look at the chat in Beeper before you ask for a new send.
- Hosted Warden gets the participants of a chat for your approval, and a fingerprint (SHA-256) of a draft. It does not get the text of a draft from Beeper.
- Hosted Warden also learns if another chat of the same account has the same name, so that it can warn you. It learns if you can see a difference between the chats, or if the bridge cannot tell. This counts each chat of the account, also a blocked one. Hosted Warden does not learn which chat it is.
- Beeper has no call that checks a chat and writes or sends in one step. The bridge cannot see a change in the last moment before a write. So a draft that you start in that moment can be overwritten, and a send can miss an edit of the draft.
- After it writes a draft, the bridge reads the chat again. If Beeper then shows no draft, the result is `DRAFT_OUTCOME_UNKNOWN`. Look at the chat in Beeper before you ask for a new draft.

### Remove Beeper

```sh
warden bridge beeper disconnect
```

This removes the token from this Mac and turns all accounts and the writes off. Your chat limits stay. Then remove the token in Beeper too.

`warden bridge disconnect` revokes this Mac in Hosted Warden. It keeps the Beeper token on this Mac for the next pair. `warden uninstall` removes the Beeper token with the `bridge` folder. If it keeps your data, for example with `--keep-data`, the token stays. Then run `warden bridge beeper disconnect` before you uninstall.

### Versions

Hosted Warden and the bridge can have different versions. The bridge learns what the server supports before it says what it can serve.

1. The server names its providers in the header `warden-bridge-providers` of the WebSocket upgrade, for example `whatsapp/1,beeper/2,beeper/3`. `beeper/2` can only read. `beeper/3` also has the drafts and the sends.
2. The bridge announces Beeper in `hello` only if the header names it, Beeper is connected and an account is on. If writes are on and the server offers `beeper/3`, the bridge announces `beeper/3`. Otherwise, the bridge announces `beeper/2` only if the server offers it. With `beeper/2`, the bridge refuses all writes. If writes are off and the server offers only `beeper/3`, the bridge omits Beeper from the next `hello`.
3. The bridge announces WhatsApp to every server. On a Mac without the WhatsApp reader, it does not announce WhatsApp after you connected Beeper one time.
4. With Beeper, the bridge also sends a random connection ID. The ID stays the same during a pause, an outage and a restart. It changes when you connect Beeper again, or when you choose an account after all accounts were off. So Hosted Warden sees each removal, also one from a time when the bridge did not run.
5. If nothing is left to serve, the bridge sends a `hello` without a provider to a server that supports Beeper. It then stays connected and gives no data.

| Mac | Server | Result |
|---|---|---|
| Earlier version | New | WhatsApp, as before. The Mac ignores the header. |
| New, no Beeper | Each one | WhatsApp, as before |
| New, WhatsApp and Beeper | Earlier version | WhatsApp only. Beeper starts at the first connection after the server gets its new version. |
| New, WhatsApp and Beeper, writes on | New | Both, with drafts and sends |
| New, WhatsApp and Beeper, writes off | New | Both. Beeper can only read. |
| New, with Beeper | Only `beeper/2` | Beeper reads, as before. No drafts and no sends. |
| Only `beeper/2` | New | Beeper reads, as before. No drafts and no sends. |
| New, only Beeper | Earlier version | No `hello`. The bridge tries again until the server supports Beeper. `pair` stops with a message. |

Deploy Hosted Warden first. Then release the Mac version that has Beeper.

## Rules for one chat

In Hosted Warden, a WhatsApp rule for one chat needs the exact chat ID, such as `15551234567@s.whatsapp.net`. The Rules page does not ask your Mac for names.

## Attachments

The largest WhatsApp file through the bridge is 512 KiB. A larger file returns `too_large`. When an agent asks for text, your Mac makes the text, and the file stays on your Mac. The text of a voice message needs the transcription setup on this Mac. See [reference.md](reference.md#voice-note-transcription).

## Problems

| What you see | What to do |
|---|---|
| `The bridge service did not start.` | This Mac is paired. Read the reason in the message. If the message recommends `warden bridge start`, run it and keep the terminal open. If not, a bridge service can still be there. Run `launchctl print gui/$(id -u)/dev.warden.bridge` to inspect it, and do not start another bridge. |
| `launchd has the job ..., but its file ... is gone.` | Run the `launchctl bootout` command in the message. Then run the `warden` command again. If this Mac is paired already, run `warden bridge disconnect` first, then pair again with a new token. |
| `The WhatsApp reader is not available.` | Run `warden whatsapp enable`, then `warden whatsapp check`. |
| `Beeper does not answer on this Mac.` | Open Beeper, and check that its API is on. |
| `This Mac has nothing to serve.` | Run `warden bridge beeper accounts`, and choose an account. If one is on, Hosted Warden does not support Beeper yet. |
| `This Mac is not paired.` | Run `warden bridge pair`. |
| `This Mac is paired already.` | To use a new token, run `warden bridge disconnect` first. |
| `Hosted Warden does not accept this token.` | The token expired, or somebody revoked it. Run `warden bridge disconnect`, then pair again with a new token. |
| `Another bridge process uses this device now.` | A second process uses the same token. Stop one of them, then run `warden service start`. If you did not start it, revoke the device in Integrations. |
| `An earlier pair did not complete, and it left a copy of its token` | Run `warden bridge disconnect`. It removes the copy. Then revoke the earlier device in Integrations, and pair again. |
| `Hosted Warden needs a newer bridge.` | Run `warden update`, then `warden service start`. |
| `Hosted Warden sent an answer that the bridge does not accept.` | Run `warden update`, then `warden service start`. |
| `The loaded job ... does not come from its present file ...` | The job and the file come from different installations of this bridge. Run `warden bridge disconnect`, then pair again with a new token. |
| `The loaded job ... and its file ... belong to different Warden installs` | Warden changes neither of them, and a disconnect keeps the token and the pause. Do the step in the message, then run the `warden` command again. |
| `Another program changed ...` | Another program changed the service or its file while the command ran. Warden did not load or remove the new one. A disconnect keeps the token and the pause. Inspect the file, then run the command again. |
| `... is not a valid definition of the bridge service ...` | The service file names your Warden folder, but it is not the file that `warden bridge pair` writes, or it starts another program than this Warden installation. Warden does not use, change or remove it. Inspect the file, and move it to another folder. Then run the command again. |
| `The loaded job ... does not run the bridge service of this Warden installation.` | The job names your Warden folder, but it starts another program. Warden does not start, stop or remove it. Run the `launchctl print` command in the message to inspect it. |
| `A bridge process of an earlier pair still runs on this Mac.` | The file `device.json` is gone, but a process still has its token in memory. Run `warden bridge disconnect`, then pair again. |
| `Warden cannot read the bridge lock file.` in the log | The bridge stopped, because it could not confirm that it is the only process. After an error that can pass, macOS starts the service again. If the service stays stopped, correct the problem, then run `warden service start`. |
| `The bridge revocation file is not valid` | Look at this device in Integrations. If it is still active, delete `bridge/revoked`, then run `warden service start`. If not, run `warden bridge disconnect`, then pair again. |
| `The bridge service record is not valid` | Look for a file that ends with `.bridge.plist` in `~/Library/LaunchAgents`. Delete `bridge/service.json`. Then run the command again with the `WARDEN_SERVICE_PREFIX` of that file. |
| `This Warden folder already has the bridge service ...` | An earlier pair with another prefix left its service. Run `warden bridge disconnect`, then pair again. |
| `This Warden folder has two bridge services` | Do the step in the message for the service that you do not use. Then run `warden bridge disconnect` again. |
| `launchd does not say whether ... runs.` | macOS did not answer. Log in to the desktop of this Mac, and run the command again. |
| `A new start cannot repair this problem` in the log | Correct the problem in the line before it. Then run `warden service start`. |
| `Warden cannot write in the bridge folder` in the log | The service did not connect, because Warden cannot save a revocation or a replacement now. Make sure that the disk is not full and that you can write in the `bridge` folder. Then run `warden service start`. |
| The state is `unknown` | A bridge process runs, but its saved status is old, comes from before the last pause or resume, or belongs to another process. It is also possible that Warden cannot read a pause file, or that a process still runs without a saved pair. In the last case, the status tells you to run `warden bridge disconnect`. Wait a minute, then run `warden bridge status` again. If the state stays, check that the disk is not full, then run `warden service restart`. To stop all access at once, run `warden bridge pause`. |
| The state is `offline` | Check that the bridge runs with `warden service status`, the Mac is awake and the network works. The bridge connects again by itself. |

If you lose this Mac, revoke the device in Integrations at once.

`warden bridge disconnect` stops the access first, and `warden bridge resume` gives no access while the command runs. If the command stopped before its end, run `warden bridge resume` to use the bridge again, or run `warden bridge disconnect` again. After Hosted Warden confirmed the revocation, only `warden bridge disconnect` helps, because the bridge does not connect with a revoked device.

If Hosted Warden does not answer, `warden bridge disconnect` keeps the token, and the bridge stays paused until you run `warden bridge resume`. The background service is stopped. To use the bridge again, run `warden bridge resume`, then `warden service start`. To complete the disconnect, run `warden bridge disconnect` again later, or revoke the device in Integrations.

`warden bridge disconnect --local-only` changes only this Mac. It stops the service, removes the service file, clears the local status and removes the token. If macOS does not confirm that the service is gone, the token stays, and the bridge stays paused. Caution: Hosted Warden can still accept the token until you revoke the device in Integrations.

If `device.json` is gone, `warden bridge disconnect` still stops the service and each bridge process of this Warden folder. If Warden cannot confirm that a process stopped, the bridge stays paused.

## Files

All files are in the `bridge` folder of your Warden folder. Only your user can read them.

| File | Content |
|---|---|
| `device.json` | The server address, the device ID, the label, the token and `pairId`. `pairId` is a random name that each new pair gets. It is not a secret. A pair from an earlier version of Warden has no `pairId`, and Warden then uses the device ID in its place. |
| `policy.json` | Your limits of the chats, if you made them, and the chosen Beeper accounts |
| `beeper.enc`, `beeper-key` | The address and the token of Beeper, encrypted, and the key |
| `beeper-writes.json` | The used approvals and request IDs of Beeper drafts and sends, as hashes with times. It has no text and no chat. The bridge keeps an entry with a known result for at least 30 days, and at least until its approval expires. After that, a later write removes the entry. The bridge always keeps an entry without a known result. If the file is damaged, the bridge writes nothing to Beeper. Do not delete it: an old approval could then work again until it expires. |
| `paused` | The pause, while it is on |
| `disconnecting` | The pause of `warden bridge disconnect`. It stays after a disconnect that did not complete, until `warden bridge resume` |
| `pause-generation` | A random value that each pause changes. It shows the bridge a pause that is over. |
| `server-pause` | A random value while Hosted Warden pauses the bridge. `warden bridge resume` removes it. |
| `status.json` | The last state. It has no token, chat or message. |
| `revoked` | The ID of a device that Hosted Warden revoked. It stays until you disconnect or pair again. |
| `replaced` | The ID of a device that another process uses now. `warden service start`, `warden service restart` and `warden bridge start` remove it. A disconnect and a new pair also remove it. |
| `service.json` | The label, the generation and the program of the service. A pair writes it before it installs the service, so a disconnect also finds a service whose installation did not complete. It has no token. |
| `revoked.*.tmp`, `replaced.*.tmp` | A record that Warden did not complete, because the process stopped or the disk gave an error. It has the same effect as the complete record, and the same commands remove it. |
| `replaced.fallback` | An empty file that Warden makes when it cannot write `replaced`. It has the same effect as `replaced`, and the same commands remove it. |
| `revoked.<key>` | A marker that Warden makes when Hosted Warden revokes this Mac while Warden cannot read `daemon.lock`. `<key>` is the `pairId`, or the device ID of a pair without one. The name is the record, and the content does not matter. It has the same effect as `revoked`, but only for that pair. `warden bridge disconnect` and `warden bridge pair` remove it. |
| `replaced.<key>` | The same type of marker, for a device that another process uses now. It has the same effect as `replaced`, but only for that pair. `warden service start`, `warden service restart` and `warden bridge start` remove the marker of the present pair. `warden bridge disconnect` and `warden bridge pair` remove the markers of all pairs. |
| `write-check`, `write-check.*.tmp` | The test file of the service. The service removes it before it connects. If one stays after a stop or a disk error, it has no effect. |
| `daemon.lock` | The lock of the process that runs |
| `pair.lock`, `service.lock` | The locks of a command, while it runs |

Do not copy `device.json` to another computer. Pair each Mac with its own token. Hosted Warden accepts one Mac at a time.

## Staging

For a test of the staging service, set the environment variable for each command. `warden bridge pair` gives the variable to the background service.

```sh
WARDEN_BRIDGE_ENV=staging warden bridge pair --url https://staging.salvorsecurity.com
WARDEN_BRIDGE_ENV=staging warden bridge status
```

Without this variable, the bridge accepts only the production server.
