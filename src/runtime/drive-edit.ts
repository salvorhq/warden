/** The wiring of gdrive_trash_file, gdrive_restore_file, gdrive_copy_file and gdrive_share_file. Self-hosted Warden always gives it. The hosted service gives it only while the owner has writes on. */
import { DriveEditApi } from "../drive/edit-api.js";
import { DriveEditFlow } from "../drive/edit-flow.js";
import { DriveEditPolicy } from "../drive/edit-policy.js";
import { registerDriveEditTools } from "../mcp/drive-edit.js";
import type { DriveEditPort } from "../ports/drive-edit.js";

/** `fetchImpl`: the one transport of these tools. */
export const localDriveEdit = (fetchImpl: typeof fetch): DriveEditPort => ({ accounts, tokens, rules, labels, config, lifecycle, drive, drivePolicy }) => {
  const flow = new DriveEditFlow({ accounts, lifecycle, drive, policy: new DriveEditPolicy(rules, labels, drivePolicy, config.thresholds.purpose_fit_min),
    apiFor: (a) => new DriveEditApi({ base: config.email.google.drive_api, account: a.id, fetchImpl,
      bearer: () => tokens.fresh(a.id), refresh: () => tokens.invalidate(a.id) }) });
  return { flow, registerTools: (server, context) => registerDriveEditTools(server, flow, context) };
};
