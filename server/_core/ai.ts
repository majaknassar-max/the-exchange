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
  | "BAD_REQUEST €| "FORBIDDEN" | "TOO_MANY_REQUESTS" | "SERVICE_UNAVAILABLE" | "INTERNAL_SERVER_ERROR";
