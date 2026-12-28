# Connect WhatsApp to Hosted Warden

Hosted Warden cannot read WhatsApp by itself. The bridge is a small program on your Mac. It reads WhatsApp on your Mac and sends one answer for each approved request.

- Your Mac opens the connection. You open no port on your network.
- The bridge can only read. It cannot send, change or delete a message.
- Your rules and approvals in Hosted Warden apply to each request.
- You can pause the bridge or revoke this Mac at any time.

The first version needs macOS, the WhatsApp desktop app and an awake Mac. It reads only the history that WhatsApp keeps on this Mac.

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
| `warden bridge status` | Shows the state, the server, the reader, the last connection and the last error. `--json` gives JSON. |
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
- If the file has an error, the bridge blocks all chats until you correct it.

A change works at once. You do not have to start the bridge again.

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
| `policy.json` | Your limit of the chats, if you made it |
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
