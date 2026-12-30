// Report what happens in this app to the platform, so the site owner's triggers can
// act on it (Site Triggers: "when someone signs up, tell the team").
//
// TRUST MODEL — jobs.ts the other way round. The platform injects two variables into
// the PUBLISHED app only: EVENT_SIGNING_SECRET (a per-app whsec_ key) and
// PLATFORM_EVENTS_URL. emitEvent signs each request the Standard Webhooks way
// (webhook-id / webhook-timestamp / webhook-signature, HMAC-SHA256 over
// `${id}.${timestamp}.${body}`), so only this app's server can report for it. Call it
// from server code only: a browser never holds the key, so whatever happens in the
// browser goes through the app's own backend first, and a visitor cannot forge an
// event that starts the owner's Loop. In a dev preview neither variable is set and
// emitEvent does nothing.
//
// The platform treats what is reported as untrusted data. Never put secrets or
// passwords in `data`; contact details (an email) are fine, the platform masks them
// where they must not show.
import { createHmac, randomUUID } from "node:crypto";

/** The types an app may report: a signup, a visitor's first message in a chat
 *  conversation, or one of the app's own `app.<name>` events. */
export const EVENT_TYPE_RE = /^(visitor\.(signed_up|message_received)|app\.[a-z0-9_]{1,64})$/;
export const EVENT_TIMEOUT_MS = 5_000;
/** One retry, same id: the platform keeps one event per webhook-id. */
export const EVENT_ATTEMPTS = 2;

/** `webhook-signature` for one request: "v1," + base64 HMAC-SHA256, keyed with the
 *  base64 bytes after `whsec_`. Exported for tests and tooling. */
export function signEvent(secret: string, id: string, timestamp: string, body: string): string {
  if (!secret.startsWith("whsec_")) throw new Error("EVENT_SIGNING_SECRET must start with whsec_");
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const mac = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return `v1,${mac}`;
}

export interface EmitOptions {
  /** The event's id: a retry of the same occurrence must reuse it. Default: random. */
  id?: string;
  fetchImpl?: typeof fetch;
}

/** Report `type` with `data`. Resolves true when the platform accepted it, false when
 *  it did not or reporting is not configured (dev preview). Never throws: a report
 *  that cannot be made must not break what the app was doing. */
export async function emitEvent(type: string, data: Record<string, unknown> = {},
                                opts: EmitOptions = {}): Promise<boolean> {
  const url = process.env.PLATFORM_EVENTS_URL ?? "";
  const secret = process.env.EVENT_SIGNING_SECRET ?? "";
  if (!url || !secret) return false;
  if (!EVENT_TYPE_RE.test(type)) {
    // eslint-disable-next-line no-console
    console.warn(`[events] not reported: "${type}" is not visitor.signed_up, visitor.message_received or app.<name>`);
    return false;
  }
  const id = opts.id ?? `evt_${randomUUID()}`;
  let body: string;
  try {
    // A bigint (a bigint column's value) goes as its digits; a value JSON cannot
    // hold (a cycle) stops the report, never the caller.
    body = JSON.stringify({ type, data }, (_key, value) =>
      typeof value === "bigint" ? value.toString() : value);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[events] "${type}" not reported: ${String(err)}`);
    return false;
  }
  const doFetch = opts.fetchImpl ?? fetch;
  for (let attempt = 1; attempt <= EVENT_ATTEMPTS; attempt++) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), EVENT_TIMEOUT_MS);
    try {
      const res = await doFetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": id,
          "webhook-timestamp": timestamp,
          "webhook-signature": signEvent(secret, id, timestamp, body),
        },
        body,
        signal: ac.signal,
      });
      if (res.ok) return true;
      // 4xx: the platform refused this event (bad type, too large, over the rate
      // limit): an immediate retry would be refused the same way.
      if (res.status < 500) {
        // eslint-disable-next-line no-console
        console.warn(`[events] "${type}" refused: ${res.status}`);
        return false;
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      if (attempt === EVENT_ATTEMPTS) console.warn(`[events] "${type}" not reported: ${String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }
  return false;
}

/** emitEvent without waiting for it: for a request path that must not slow down
 *  (a signup answers before the report is made). */
export function reportEvent(type: string, data: Record<string, unknown> = {}, opts: EmitOptions = {}): void {
  void emitEvent(type, data, opts).catch(() => undefined);
}
