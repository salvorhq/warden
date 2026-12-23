import { z } from "zod";

/**
 * The `pending` object of a tool answer. One schema for every tool.
 * approval_url is optional: a link to the approval page of the request in the owner web app, or its path when no public
 * web address is configured. It is present only when the owner must answer. The message holds the same link.
 */
export const pendingObject = z.object({
  request_id: z.string(), expires_at: z.string(), items: z.array(z.string()), message: z.string(),
  approval_url: z.string().optional(),
});
