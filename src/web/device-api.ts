/**
 * The device API of a paired iPhone (docs/devices.md), under /api/device/. Self-hosted only. The web core
 * (src/handlers/web.ts) checks the Host and the Origin, reads the JSON body and writes the answer. This file never sees a cookie.
 *
 * The first check runs before the body is read. The second one and the whole decision run in one transaction, with no
 * await: a revocation, a second decision or a change of the request comes before all of it or after all of it.
 */
import { createHash } from "node:crypto";
import type { App } from "../app.js";
import { EDIT_CARD, type OwnerSummary } from "../application/connector.js";
import { OwnerDecisionError } from "../application/lifecycle.js";
import { DeviceError, deviceName, p256Key, sha256Hex, verifySignature, type ActiveDevice, type DeviceStore, type PushState } from "../device-pairing.js";
import { GMAIL_CARD } from "../gmail/text.js";
import { agentNames } from "./words.js";
import { requestTitle } from "./pages/approvals.js";
import { isWriteOperation } from "./rule-changes.js";
import { sameSecret } from "./same-secret.js";
import { serviceOfRequest } from "./services.js";
import type { RouteMethod } from "./routes.js";

export interface DeviceCall {
  authorization: string | undefined;
  params: string[];
  /** The JSON value of the body. undefined: the body is no JSON. */
  body(): Promise<unknown>;
}
export interface DeviceAnswer { status: number; body: object }
export interface DeviceRoute {
  name: string; method: RouteMethod; path: string;
  /** A request with no body is the same as an empty object. */
  bodyOptional?: true;
  handle(call: DeviceCall): Promise<DeviceAnswer>;
}
type Work = (call: Omit<DeviceCall, "body"> & { body(): Promise<Record<string, unknown>> }) => Promise<object>;

/** Every refusal is JSON with one word. */
const route = (name: string, method: RouteMethod, path: string, work: Work): DeviceRoute => ({ name, method, path, handle: async (call) => {
  try {
    return { status: 200, body: await work({ ...call, body: async () => {
      const sent = await call.body();
      if (sent === null || typeof sent !== "object" || Array.isArray(sent)) throw new DeviceError(400, "invalid_request");
      return sent as Record<string, unknown>;
    } }) };
  } catch (error) {
    if (!(error instanceof DeviceError)) throw error;
    return { status: error.status, body: { error: error.code } };
  }
} });

/** One approval on the phone. content_hash covers every field except the two times. */
export interface SelfHostedApproval {
  id: string; agent: string; agent_id: string; integration: string; tool: string; summary: string; purpose: string | null;
  args: Record<string, unknown>; risk_level: "low" | "medium" | "high"; created_at: string; expires_at: string; content_hash: string;
}

/** JSON with sorted keys and no spaces. The input is plain JSON data. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function contentHash({ id, agent, agent_id, integration, tool, summary, purpose, args, risk_level }: Omit<SelfHostedApproval, "content_hash" | "created_at" | "expires_at">): string {
  return createHash("sha256").update(canonicalJson({ id, agent, agent_id, integration, tool, summary, purpose: purpose ?? null, args, risk_level })).digest("hex");
}

export const decisionMessage = (d: { instance_id: string; request_id: string; content_hash: string; decision: string; nonce: string; expires_at: string }): string =>
  ["warden-decision-v1", d.instance_id, d.request_id, d.content_hash, d.decision, d.nonce, d.expires_at].join("\n");

const ISO_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
/** The milliseconds of an ISO 8601 time. NaN: the text has another form, or the date or the time does not exist. Date.parse alone changes February 30 to March 2. */
export function isoTime(value: string): number {
  const local = ISO_TIME.exec(value)?.[1];
  const utc = Date.parse(`${local}Z`);
  return Number.isFinite(utc) && new Date(utc).toISOString().slice(0, 19) === local ? Date.parse(value) : NaN;
}

const text = (body: Record<string, unknown>, name: string, max = 512): string => {
  const value = body[name];
  if (typeof value !== "string" || !value || value.length > max) throw new DeviceError(400, "invalid_request");
  return value;
};

/** The body has no field except these. */
const only = (body: Record<string, unknown>, ...names: string[]): void => {
  if (Object.keys(body).some((name) => !names.includes(name))) throw new DeviceError(400, "invalid_request");
};

export function deviceApi(app: App, store: DeviceStore, instanceName: string, now: () => number = Date.now): DeviceRoute[] {
  /**
   * Everything that the owner approves is in `summary` and `args`, so the hash covers it: the full question, the arguments of the
   * call, the target of each item that waits, and the exact text that leaves.
   */
  function approval(request: OwnerSummary): SelfHostedApproval {
    const waiting = request.items.filter((item) => item.state === "pending");
    const nameOf = agentNames([...app.agents.list(), request.agent]);
    const callArgs = request.operation?.args;
    const args = JSON.parse(JSON.stringify({
      ...(callArgs !== null && typeof callArgs === "object" && !Array.isArray(callArgs) ? callArgs : callArgs == null ? {} : { arguments: callArgs }),
      approval_items: waiting.map(({ resource, description, reason, count }) => ({ resource, description, reason, count })),
      ...(request.outgoing ? { outgoing: request.outgoing } : {}),
      ...(request.unreadable ? { unreadable: true } : {}),
    })) as Record<string, unknown>;
    const writes = isWriteOperation(request.operation?.op) || Boolean(request[EDIT_CARD] ?? request[GMAIL_CARD] ?? request.outgoing);
    const vault = new Map(request.operation ? [] : app.vault.all().map((item) => [item.uri, item.sensitivity]));
    const levels = waiting.map((item) => vault.get(item.resource) ?? "medium");
    const content = {
      id: request.id, agent: nameOf(request.agent), agent_id: request.agent, integration: serviceOfRequest(request), tool: request.operation?.op ?? "request_data",
      summary: request.unreadable ? "Warden cannot read this request. You can only deny it." : request.question?.trim() || requestTitle(request, nameOf),
      purpose: request.purpose || null, args,
      risk_level: writes || request.unreadable || levels.includes("high") ? "high" as const : levels.every((level) => level === "low") ? "low" as const : "medium" as const,
    };
    return { ...content, created_at: request.created_at, expires_at: request.expires_at, content_hash: contentHash(content) };
  }
  /** Read only: it applies no expiry. A due or answered request is not in the list. */
  const waitingRequests = () => app.owner.list({ readOnly: true });
  const waitingRequest = (id: string) => waitingRequests().find((request) => request.id === id);
  const instance = () => ({ instance_id: store.instance().instance_id, instance_name: instanceName });

  const paired = (name: string, method: RouteMethod, path: string, work: (device: ActiveDevice, body: Record<string, unknown>, params: string[]) => object): DeviceRoute =>
    route(name, method, path, async ({ authorization, params, body }) => {
      const first = store.authenticate(authorization);
      if (method === "GET") return work(first, {}, params);
      const sent = await body();
      // The body can take long to arrive. The device must still be a paired one.
      return work(store.authenticate(authorization), sent, params);
    });

  /** The push of the calling device. It never has the credential. */
  const pushState = (push: PushState | null) => ({ push_configured: push !== null, push_registration_id: push?.registration_id ?? null, push_expires_at: push?.expires_at ?? null });

  /** The last check of the device and the change are one transaction. A revocation in another process comes before both or after both. */
  function change<T>(authorization: string | undefined, work: (device: ActiveDevice) => T): T {
    // A refusal is a value here, not an exception: the nonce stays used after a bad signature.
    const result = store.locked((): { answer: T } | { refusal: DeviceError } => {
      try { return { answer: work(store.authenticate(authorization)) }; }
      catch (error) {
        if (error instanceof DeviceError) return { refusal: error };
        throw error;
      }
    });
    if ("refusal" in result) throw result.refusal;
    return result.answer;
  }

  /** As paired, but with the change in one transaction. */
  const changing = (name: string, path: string, work: (device: ActiveDevice, body: Record<string, unknown>) => object): DeviceRoute =>
    route(name, "POST", path, async ({ authorization, body }) => {
      store.authenticate(authorization);
      const sent = await body();
      return change(authorization, (device) => work(device, sent));
    });

  /** The registration of each device that waits for the answer of Warden Cloud. An end or a newer one in the meantime takes its place, so a late answer stores nothing. */
  const waitingPushes = new Map<string, string>();
  /** false: no device waits for this registration. */
  const endWaitingPush = (registrationId: string, deviceId?: string): boolean => {
    let ended = false;
    for (const [device, id] of waitingPushes) if (id === registrationId && (deviceId === undefined || device === deviceId)) ended = waitingPushes.delete(device);
    return ended;
  };

  /** The signature proves that the iPhone wants this credential. Only Warden Cloud knows if the credential belongs to the key of that iPhone. */
  async function installPush(authorization: string | undefined, body: Record<string, unknown>): Promise<object> {
    only(body, "instance_id", "registration_id", "push_credential", "expires_at", "nonce", "signature_b64");
    const instanceId = text(body, "instance_id");
    const push = { registration_id: text(body, "registration_id"), credential: text(body, "push_credential"),
      expires_at: text(body, "expires_at"), nonce: text(body, "nonce"), signature_b64: text(body, "signature_b64") };
    // The nonce is used before the call, so one nonce gives one call at most.
    const device = change(authorization, (found) => { store.checkPush(found, instanceId, push); return found; });
    waitingPushes.set(device.device_id, push.registration_id);
    try {
      const answer = await app.pushCheck?.(device, instanceId, push);
      if (answer === "refused") throw new DeviceError(409, "push_credential_refused");
      if (answer !== "valid") throw new DeviceError(503, "push_check_unavailable");
      return change(authorization, (found) => {
        if (waitingPushes.get(found.device_id) !== push.registration_id) throw new DeviceError(409, "push_registration_ended");
        store.storePush(found, push);
        return pushState(store.pushOf(found.device_id));
      });
    } finally { endWaitingPush(push.registration_id, device.device_id); }
  }

  function decide(device: ActiveDevice, body: Record<string, unknown>, id: string): object {
    const decision = text(body, "decision");
    const signed = { decision, instance_id: text(body, "instance_id"), request_id: text(body, "request_id"), content_hash: text(body, "content_hash"), nonce: text(body, "nonce"), expires_at: text(body, "expires_at") };
    const signature = text(body, "signature_b64");
    if (decision !== "approve" && decision !== "deny") throw new DeviceError(400, "invalid_decision");
    if (signed.request_id !== id) throw new DeviceError(400, "request_mismatch");
    if (signed.instance_id !== store.instance().instance_id) throw new DeviceError(400, "instance_mismatch");
    const until = isoTime(signed.expires_at);
    if (!Number.isFinite(until)) throw new DeviceError(400, "invalid_expires_at");
    if (now() > until) throw new DeviceError(400, "decision_expired");
    store.useNonce(signed.nonce, device.device_id, id, until);
    if (!verifySignature(device.public_key_x963_b64, decisionMessage(signed), signature)) throw new DeviceError(401, "invalid_signature");
    const request = waitingRequest(id);
    if (!request) throw new DeviceError(409, "not_pending");
    if (!sameSecret(approval(request).content_hash, signed.content_hash)) throw new DeviceError(409, "content_hash_mismatch");
    try {
      const result = app.owner.decide(id, decision === "approve" ? "allow_once" : "deny", undefined, { surface: "device", user: device.device_id, device_name: device.device_name });
      // A deny rule of the owner defeats an approval, as on the web page.
      return { id, decision, status: decision === "deny" || result.denied >= result.changed ? "denied" : result.denied ? "partly_approved" : "approved" };
    } catch (error) {
      if (!(error instanceof OwnerDecisionError)) throw error;
      throw new DeviceError(409, error.reason === "refused" ? "decision_refused" : "not_pending");
    }
  }

  return [
    route("device.pair.register", "POST", "/api/device/pair/register", async ({ body }) => {
      const sent = await body();
      const code = text(sent, "code");
      const name = deviceName(text(sent, "device_name"));
      const key = text(sent, "public_key_x963_b64");
      if (!name) throw new DeviceError(400, "invalid_device_name");
      if (!p256Key(key)) throw new DeviceError(400, "invalid_public_key");
      const { session_id, device_id, instance_id, instance_fingerprint, confirm_code, poll_secret, expires_at } = store.register(code, name, key);
      return { session_id, device_id, instance_id, instance_name: instanceName, instance_fingerprint, confirm_code, poll_secret, expires_at };
    }),
    route("device.pair.status", "POST", "/api/device/pair/status", async ({ body }) => {
      const sent = await body();
      const found = store.poll(text(sent, "session_id"), text(sent, "poll_secret"));
      return found.status === "confirmed" ? { ...found, ...instance(), instance_fingerprint: store.instance().instance_fingerprint } : found;
    }),
    paired("device.me", "GET", "/api/device/me", ({ device_id, device_name, paired_at }) => ({ ...instance(), device_id, device_name, paired_at, ...pushState(store.pushOf(device_id)) })),
    paired("device.approvals", "GET", "/api/device/approvals", () => ({ ...instance(), approvals: waitingRequests().map(approval) })),
    paired("device.approvals.show", "GET", "/api/device/approvals/:request", (_device, _body, [id]) => {
      const request = waitingRequest(id!);
      if (!request) throw new DeviceError(404, "not_found");
      return { ...instance(), approval: approval(request) };
    }),
    paired("device.nonce", "POST", "/api/device/nonce", (device, body) => {
      const id = text(body, "request_id");
      if (!waitingRequest(id)) throw app.pending.peek(id) ? new DeviceError(409, "not_pending") : new DeviceError(404, "not_found");
      return { ...store.issueNonce(device.device_id, id), instance_id: store.instance().instance_id };
    }),
    route("device.decide", "POST", "/api/device/approvals/:request/decision", async ({ authorization, params, body }) => {
      store.authenticate(authorization);
      const sent = await body();
      // A refusal is a value here, not an exception: the nonce stays used after a bad signature or a wrong hash.
      const result = store.locked(() => {
        try { return { answer: decide(store.authenticate(authorization), sent, params[0]!) }; }
        catch (error) {
          if (error instanceof DeviceError) return { refusal: error };
          throw error;
        }
      });
      if (result.refusal) throw result.refusal;
      return result.answer!;
    }),
    { ...changing("device.push.nonce", "/api/device/push/nonce", (device, body) => {
      only(body);
      return { ...store.issuePushNonce(device.device_id), instance_id: store.instance().instance_id };
    }), bodyOptional: true },
    route("device.push", "POST", "/api/device/push", async ({ authorization, body }) => {
      store.authenticate(authorization);
      return installPush(authorization, await body());
    }),
    changing("device.push.remove", "/api/device/push/remove", (device, body) => {
      only(body, "registration_id");
      const id = text(body, "registration_id");
      endWaitingPush(id, device.device_id);
      store.removePush(device.device_id, id);
      return pushState(store.pushOf(device.device_id));
    }),
    // It reads no device token: the revocation token is the only way in. The iPhone takes only the exact refusal as proof that the registration is gone.
    route("device.push.revoke", "POST", "/api/device/push/revoke", async ({ body }) => {
      const sent = await body();
      only(sent, "revocation_token");
      const token = text(sent, "revocation_token");
      const waited = endWaitingPush(sha256Hex(token));
      if (!store.revokePush(token) && !waited) throw new DeviceError(404, "registration_not_found");
      return { revoked: true };
    }),
  ];
}
