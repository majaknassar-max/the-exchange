import { env } from "./env";
import { currentVisitorCountry } from "./region";

// Site AI client. The app holds one scoped credential (APP_AI_TOKEN) and
// calls the platform, which checks the site's enabled models and limits, calls
// the model with the platform's key and bills the site's owner. The app never
// holds a model provider key.
//
// SERVER ONLY. Call it from a tRPC procedure or another server module; the
// browser reaches AI features through the app's own API, never this file.
// generateResponse returns the whole answer; streamResponse yields it as the
// model writes it.

export type AiErrorCode =
  | "not_configured"   // no APP_AI_URL / APP_AI_TOKEN in this environment
  | "invalid_request"  // a parameter the platform does not accept, or too large
  | "unauthorized"     // the token is not valid (the app needs a new build or publish)
  | "quota_exceeded"   // the owner cannot pay, or a daily / monthly limit is spent
  | "model_not_allowed"  // the model is not enabled for this site (the message lists those that are), or no longer offered
  | "region_not_allowed" // a Claude model, and the visitor is where Anthropic does not serve (or no country was named)
  | "ai_disabled"      // the owner has not enabled AI for this site
  | "paused"           // the owner, a spend breaker or the platform paused AI
  | "rate_limited"     // too many calls; retryAfterSeconds says when to try again
  | "upstream_failed"  // the model failed or timed out; not charged
  | "timeout"          // no answer in time; the call may still finish and be charged
  | "failed";          // anything else, including network errors and the caller's abort

/** AI failures carry a code so callers can degrade instead of answering 500. */
export class AiError extends Error {
  constructor(
    message: string,
    readonly code: AiErrorCode,
    readonly status?: number,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "AiError";
  }
}

/** The tRPC codes a failed AI call reaches the page with. Never BAD_GATEWAY or
 *  GATEWAY_TIMEOUT: the CDN in front of the live site replaces a 502 or 504
 *  with its own HTML page, and the page gets a JSON parse error instead. */
export type AiPageErrorCode =
  | "BAD_REQUESTR | "FORBIDDEN" | "TOO_MANY_REQUESTS" | "SERVICE_UNAVAILABLE" | "INTERNAL_SERVER_ERROR";

const PAGE_MESSAGES: Record<AiPageErrorCode, string> = {
  BAD_REQUEST: "This request could not be processed.",
  FORBIDDEN: "This feature is not available in your region.",
  TOO_MANY_REQUESTS: "Too many requests right now. Please try again in a moment.",
  SERVICE_UNAVAILABLE: "This AI feature is unavailable right now. Please try again later.",
  INTERNAL_SERVER_ERROR: "Something went wrong. Please try again.",
};

/**
 * What a procedure throws for a failed AI call:
 * `throw new TRPCError(aiErrorForPage(e, message))`. `message` is what the page
 * shows, in its own language; left out, a short English one. Anything that is
 * not an AiError becomes INTERNAL_SERVER_ERROR, kept as the cause.
 */
export function aiErrorForPage(
  e: unknown,
  message?: string,
): { code: AiPageErrorCode; message: string; cause: unknown } {
  let code: AiPageErrorCode = "INTERNAL_SERVER_ERROR";
  if (e instanceof AiError) {
    code = e.code === "rate_limited" ? "TOO_MANY_REQUESTS"
      : e.code === "invalid_request" ? "BAD_REQUEST"
      : e.code === "region_not_allowed" ? "FORBIDDEN"
      : "SERVICE_UNAVAILABLE";
  }
  return { code, message: message ?? PAGE_MESSAGES[code], cause: e };
}

export type AiInputPart =
  | { type: "input_text"; text: string }
  /** A base64 `data:` URL (image/png, image/jpeg, image/webp, image/gif); URLs are refused. */
  | { type: "input_image"; image_url: string };

export interface AiMessage {
  role: "user" | "assistant";
  content: string | AiInputPart[];
}

export interface AiJsonSchemaFormat {
  type: "json_schema";
  name: string;
  schema: Record<string, unknown>;
  strict?: boolean;
}

export interface GenerateRequest {
  /** What this call is for, e.g. "triage"; the owner sees usage per feature. */
  feature: string;
  /** A model the owner enabled; left out, the site's default model. */
  model?: string;
  instructions?: string;
  input: string | AiMessage[];
  /** Structured output; parse `outputText` as JSON when set. */
  text?: { format: AiJsonSchemaFormat | { type: "text" } };
  maxOutputTokens?: number;
  temperature?: number;
  reasoning?: { effort: "low" | "medium" | "high" };
  /** Your app's own id for the end user (the platform keeps only a hash), for per-user limits. */
  visitor?: string;
  /** The visitor's country: `visitorCountry(ctx)` from ./region. Left out, the
   *  country of the request being served (./region's visitorCountryScope). A
   *  Claude model answers only where Anthropic serves, and never without one. */
  country?: string | null;
}

export interface GenerateResult {
  /** The platform's request id; quote it when asking about a call. */
  id: string;
  /** The model that answered (the default when the request named none). */
  model: string;
  /** The model the request named; absent when it named none. */
  requestedModel?: string;
  /** The site's default answered in place of `requestedModel`, which the owner
   *  has not enabled (only when they let such a request fall back). */
  substituted: boolean;
  outputText: string;
  /** The answer stopped at `maxOutputTokens`: it is cut short. */
  truncated: boolean;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
}

// A little over the platform's own 90 s limit on the model, so its answer
// (upstream_failed, not charged) arrives before this gives up, and under the
// 100 s a CDN in front of the live site waits for the page's request. For a
// stream, the wait for it to start and for each next piece.
const DEFAULT_TIMEOUT_MS = 95_000;

const CODES = new Set<AiErrorCode>([
  "invalid_request", "unauthorized", "quota_exceeded", "model_not_allowed", "region_not_allowed",
  "ai_disabled", "paused", "rate_limited", "upstream_failed",
]);

// The code a status means when the body names none (an error from something
// in between). 403 means several things, so it has no default.
const BY_STATUS: Record<number, AiErrorCode> = {
  400: "invalid_request", 401: "unauthorized", 402: "quota_exceeded", 413: "invalid_request",
  423: "paused", 429: "rate_limited", 502: "upstream_failed", 504: "upstream_failed",
};

type ErrorBody = { error?: { code?: string; message?: string }; detail?: { error?: { code?: string; message?: string } } };

function errorFrom(status: number, body: unknown, retryAfter: string | null): AiError {
  const b = body as ErrorBody | null;
  const err = b?.error ?? b?.detail?.error;
  const code = err?.code && CODES.has(err.code as AiErrorCode) ? (err.code as AiErrorCode) : (BY_STATUS[status] ?? "failed");
  const seconds = retryAfter ? Number(retryAfter) : undefined;
  return new AiError(
    err?.message ?? `site AI call failed: ${status}`,
    code,
    status,
    Number.isFinite(seconds) ? seconds : undefined,
  );
}

function requestBody(req: GenerateRequest, stream: boolean): string {
  return JSON.stringify({
    feature: req.feature,
    model: req.model,
    instructions: req.instructions,
    input: req.input,
    text: req.text,
    max_output_tokens: req.maxOutputTokens,
    temperature: req.temperature,
    reasoning: req.reasoning,
    visitor: req.visitor,
    stream: stream || undefined,
  });
}

/** The platform's own headers on a call: the app's token, and the visitor's
 *  country, the caller's or the request's. */
function callHeaders(req: GenerateRequest, extra: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...extra, authorization: `Bearer ${env.ai.token}` };
  const country = req.country !== undefined ? req.country : currentVisitorCountry();
  if (country) headers["x-teamily-visitor-country"] = country;
  return headers;
}

function notConfigured(): AiError {
  return new AiError("Site AI is not configured (APP_AI_URL / APP_AI_TOKEN).", "not_configured");
}

function networkError(e: unknown, timedOut: boolean, timeoutMs: number): AiError {
  if (timedOut) return new AiError(`site AI gave no answer within ${timeoutMs} ms`, "timeout");
  return new AiError(`site AI call failed: ${(e as Error).message}`, "failed");
}

type Usage = { input_tokens?: number; output_tokens?: number; total_tokens?: number };
type Served = {
  id: string; model: string; requested_model?: string | null; substituted?: boolean; truncated?: boolean; usage?: Usage;
};

function result(served: Served, outputText: string): GenerateResult {
  const { id, model, usage } = served;
  return {
    id,
    model,
    requestedModel: served.requested_model ?? undefined,
    substituted: served.substituted === true,
    outputText,
    truncated: served.truncated === true,
    usage: {
      inputTokens: usage?.input_tokens ?? 0,
      outputTokens: usage?.output_tokens ?? 0,
      totalTokens: usage?.total_tokens ?? 0,
    },
  };
}

/** One model call through the platform. Throws AiError; never retries itself. */
export async function generateResponse(
  req: GenerateRequest,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<GenerateResult> {
  if (!env.ai.url || !env.ai.token) throw notConfigured();
  const ac = new AbortController();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);
  const onAbort = () => ac.abort();
  if (opts.signal?.aborted) ac.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  let res: Response;
  let body: unknown;
  try {
    res = await fetch(env.ai.url, {
      method: "POST",
      headers: callHeaders(req, { "content-type": "application/json" }),
      body: requestBody(req, false),
      signal: ac.signal,
    });
    // A body that is not JSON reads as none; one the time limit or the caller
    // cut off is a timeout or an abort, never an answer with no body.
    body = await res.json().catch((e) => {
      if (ac.signal.aborted) throw e;
      return null;
    });
  } catch (e) {
    throw networkError(e, timedOut, timeoutMs);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
  if (!res.ok) throw errorFrom(res.status, body, res.headers.get("retry-after"));
  if (!body || typeof body !== "object") throw new AiError("site AI answered with no body", "failed", res.status);
  const out = body as Served & { output_text: string };
  return result(out, out.output_text ?? "");
}

/** What streamResponse yields: each piece of text as the model writes it,
 *  then the finished call (its `outputText` is every piece together). */
export type AiStreamEvent =
  | { type: "delta"; text: string }
  | { type: "done"; result: GenerateResult };

/** One server-sent event: its name and its JSON data. */
function parseEvent(block: string): { event: string; data: any } | null {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (data.length === 0) return null;
  try {
    return { event, data: JSON.parse(data.join("\n")) };
  } catch {
    return null;
  }
}

/**
 * One model call through the platform, its answer as the model writes it.
 * Throws AiError: before the first event when the call is refused, as
 * generateResponse does; after some deltas when the model stops short
 * (upstream_failed). Leaving the loop early ends the stream to this app, not
 * the model's work: the platform reads the answer to its end and the owner
 * is billed for all of it.
 */
export async function* streamResponse(
  req: GenerateRequest,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): AsyncGenerator<AiStreamEvent, void, undefined> {
  if (!env.ai.url || !env.ai.token) throw notConfigured();
  const ac = new AbortController();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, timeoutMs);
  };
  const onAbort = () => ac.abort();
  if (opts.signal?.aborted) ac.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  let finished = false;
  try {
    arm();
    let res: Response;
    try {
      res = await fetch(env.ai.url, {
        method: "POST",
        headers: callHeaders(req, { "content-type": "application/json", accept: "text/event-stream" }),
        body: requestBody(req, true),
        signal: ac.signal,
      });
    } catch (e) {
      throw networkError(e, timedOut, timeoutMs);
    }
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw errorFrom(res.status, body, res.headers.get("retry-after"));
    }
    if (!res.body) throw new AiError("site AI answered with no body", "failed", res.status);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    for (;;) {
      let read: ReadableStreamReadResult<Uint8Array>;
      try {
        read = await reader.read();
      } catch (e) {
        throw networkError(e, timedOut, timeoutMs);
      }
      if (read.done) break;
      arm();
      buffer += decoder.decode(read.value, { stream: true });
      for (let cut = buffer.indexOf("\n\n"); cut >= 0; cut = buffer.indexOf("\n\n")) {
        const ev = parseEvent(buffer.slice(0, cut));
        buffer = buffer.slice(cut + 2);
        if (!ev) continue;
        if (ev.event === "delta" && typeof ev.data?.text === "string") {
          text += ev.data.text;
          yield { type: "delta", text: ev.data.text };
        } else if (ev.event === "done") {
          finished = true;
          yield { type: "done", result: result(ev.data ?? {}, text) };
          return;
        } else if (ev.event === "error") {
          throw errorFrom(502, ev.data, null);
        }
      }
    }
    throw new AiError("site AI stopped before the answer was finished", "upstream_failed", res.status);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    // A caller that stopped reading closes the stream to the platform.
    if (!finished) ac.abort();
  }
}
