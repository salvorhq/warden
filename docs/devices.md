# Paired iPhones

The Warden iPhone app can approve and deny the requests of a self-hosted Warden. The iPhone calls the web app over Tailscale. It uses no Funnel and no new port. Hosted Warden does not have this page or this API.

## Pair an iPhone

Before you start, set `web.public_origins` in `config.yaml` to the `https://` Tailscale address of the web app. The iPhone needs HTTPS. The QR code has the first HTTPS address of this list:

1. `web.approval_origin`
2. `web.public_origins`
3. The address of the page that you opened

If none of them is HTTPS, Warden shows an error and makes no QR code.

1. In the web app, open **Settings**, then **Manage devices**.
2. Select **Pair iPhone**.
3. Scan the QR code with the Warden app. The code works one time, for 5 minutes.
4. Compare the code on the iPhone with the code on the page.
5. If the codes are the same, select **Confirm**. If they are not, select **Reject**.

To stop an iPhone, open its `...` menu on the Devices page and select **Revoke**. It stops at once.

If you replace the web access token, every iPhone stops at once. Pair them again. If `warden token rotate web` cannot revoke the iPhones in the database, it shows an error and its exit code is 1. Correct the error, then run the command again.

## Database

Schema version 7 adds four tables: `device_instance_meta`, `device_pairing_sessions`, `paired_devices` and `device_nonces`. It changes no other table. An older Warden refuses to open a database with version 7, so make a backup before you upgrade.

Warden keeps only hashes of the pairing code, the poll secret and the device token. The one exception is a new device token. Warden keeps it from **Confirm** until the iPhone collects it. If the iPhone does not collect it in time, Warden deletes the token and revokes the device. The web app does this check at its start and every 5 seconds.

## Device API

Every path starts with `/api/device/`. Every body is JSON. The API never reads an owner cookie and never accepts an agent token. A refusal is `{ "error": "<word>" }`. A body that is too large gets `413` and `payload_too_large`. A body that is not JSON by its `Content-Type` gets `415` and `unsupported_media_type`.

| Route | Authentication |
| --- | --- |
| `POST pair/register` | The pairing code |
| `POST pair/status` | The session ID and the poll secret |
| `GET me` | `Authorization: Bearer warden_dev_...` |
| `GET approvals`, `GET approvals/:id` | The same |
| `POST nonce` | The same |
| `POST approvals/:id/decision` | The same, and a signature |
| `POST push`, `POST push/remove` | `Authorization: Bearer warden_dev_...` |

### Confirm code

1. Make the SHA-256 hash of `warden-pair-confirm-v1:<code>:<public_key_x963_b64>:<instance_fingerprint>`.
2. Take the first 30 bits, from the highest bit of the first byte.
3. Change each 5 bits to one character of `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`.
4. Write the 6 characters as `XXX-XXX`.

### Approval content

`content_hash` is the SHA-256 hash of JSON with sorted keys and no spaces. JavaScript string order (UTF-16 code units) sorts the keys. The text is UTF-8, and `/` has no escape.

`summary` has the full question. It can have more than one line. `args` has the arguments of the call and these fields:

- `approval_items`: each item that waits, with its resource, description, reason and count.
- `outgoing`: the exact text of a message, when there is one.
- `unreadable`: `true` when Warden cannot read the request. You can only deny it.

The app must show `summary` and `args` in full, because the signature covers them.

`risk_level` is `high` for a change, for an unreadable request and for a vault item with high sensitivity. It is `low` when every vault item has low sensitivity. It is `medium` for all other reads.

### Decision refusals

| Status | `error` |
| --- | --- |
| 400 | `invalid_request`, `invalid_decision`, `request_mismatch`, `instance_mismatch`, `invalid_expires_at`, `decision_expired` |
| 401 | `unauthorized`, `device_revoked`, `invalid_signature` |
| 409 | `nonce_invalid`, `nonce_expired`, `nonce_replayed`, `not_pending`, `content_hash_mismatch`, `decision_refused` |

A decision uses its nonce before the check of the signature. After a refusal, get a new nonce.

A deny rule defeats an approval. The answer is then `200` with `"status": "denied"`. The other values are `approved` and `partly_approved`.

The audit log names the iPhone in `approved_by`: `{ "surface": "device", "user": "<device_id>", "device_name": "<name>" }`.

## Push messages

The push is off until an iPhone gives Warden a push credential. Without one, Warden makes no call for it.

1. The iPhone is signed in to Warden Cloud. It asks Warden Cloud for a push credential for this instance.
2. The iPhone sends the credential to this Warden over Tailscale, with `POST push`. This Warden never gets the Cloud token of the iPhone.
3. For each new request, Warden sends one `POST` to `https://app.salvorsecurity.com/api/mobile/self-hosted/notify`.

`POST push` takes these two fields and no other field:

```json
{ "instance_id": "inst_...", "push_credential": "warden_shpush_..." }
```

The answer is `{ "push_configured": true }`. A new credential replaces the old one. `POST push/remove` takes `{}` or no body. Its answer is `{ "push_configured": false }`. `GET me` gives the current value of `push_configured`.

| Status | `error` |
| --- | --- |
| 400 | `invalid_request`, `instance_mismatch`, `invalid_push_credential` |
| 401 | `unauthorized`, `device_revoked` |

The call to Warden Cloud has the credential in its `Authorization` header. Its body has two IDs and no content of the request:

```json
{ "instance_id": "inst_...", "event_id": "req_..." }
```

Warden sends it after it stores the request, and only when an iPhone is paired. It waits 5 seconds at most, follows no redirect and does not try again. A failure does not change the request, and Warden writes no log line for it.

Warden keeps the credential as text in `device_instance_meta`, because it must send it. Warden deletes the credential when you replace the web access token with a command, and when the last paired iPhone is revoked. No answer and no log has the credential.
