import { AsyncLocalStorage } from "node:async_hooks";
import type { Context as HonoContext, MiddlewareHandler } from "hono";
import { TRPCError } from "@trpc/server";

// Where a visitor is, and whether Claude (Anthropic) may be used for them.
//
// Anthropic serves its models only in the countries it lists, and a call from
// this server shows Anthropic only the server's address, never the visitor's.
// The platform's router writes the visitor's country into every request it
// forwards here (X-Teamily-Country, replacing one the browser sent), and the
// platform gives this app the countries Claude may be used from
// (APP_ANTHROPIC_COUNTRIES). Never work the country out from X-Forwarded-For or
// an IP: a visitor can set those.
//
// SERVER ONLY.

const COUNTRY_HEADER = "x-teamily-country";
const NOT_A_COUNTRY = new Set(["XX", "T1"]); // unknown, Tor

const DEFAULT_MESSAGE = "This feature is not available in your region.";

function normalize(raw: string | null | undefined): string | null {
  const code = (raw ?? "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) && !NOT_A_COUNTRY.has(code) ? code : null;
}

/** The visitor's two-letter country code, or null when it is not known (a
 *  request that did not come through the platform's router, a scheduled job). */
export function visitorCountry(ctx: { c: HonoContext }): string | null {
  return normalize(ctx.c.req.header(COUNTRY_HEADER));
}

const scope = new AsyncLocalStorage<{ country: string | null }>();

/** Middleware: the country of the request being served, for code that has no
 *  ctx (ai.ts names it to the platform when a call leaves `country` out). */
export const visitorCountryScope: MiddlewareHandler = (c, next) =>
  scope.run({ country: normalize(c.req.header(COUNTRY_HEADER)) }, next);

/** Runs `fn` as if serving a visitor from `country`: a script trying a feature
 *  outside a request. */
export function runWithVisitorCountry<T>(country: string | null, fn: () => T): T {
  return scope.run({ country: normalize(country) }, fn);
}

/** The country of the request being served (visitorCountryScope), or null. */
export function currentVisitorCountry(): string | null {
  return scope.getStore()?.country ?? null;
}

/** The countries Claude may be used from, as the platform set them. */
function allowedCountries(): Set<string> {
  const raw = process.env.APP_ANTHROPIC_COUNTRIES ?? "";
  return new Set(raw.split(",").map((part) => normalize(part)).filter((code): code is string => code !== null));
}

/** Whether Claude may be used for a visitor from `country`; an unknown country may not. */
export function anthropicAllowed(country: string | null): boolean {
  return country !== null && allowedCountries().has(country);
}

/**
 * Call before every call to Anthropic: `@anthropic-ai/sdk`, `api.anthropic.com`,
 * or a model whose name has `claude` (also through OpenRouter, Bedrock or
 * Vertex). Throws FORBIDDEN where Claude may not be used, an unknown country
 * included. Where there is no request (a scheduled job), pass `null` for
 * `ctx`: with no visitor there is no country, so the call is refused.
 * `message` is what the page shows, in its own language; left out, a short
 * English one.
 */
export function assertAnthropicAllowed(ctx: { c: HonoContext } | null, message?: string): void {
  const country = ctx ? visitorCountry(ctx) : currentVisitorCountry();
  if (!anthropicAllowed(country)) {
    throw new TRPCError({ code: "FORBIDDEN", message: message ?? DEFAULT_MESSAGE });
  }
}

/** The model and address a call to a provider will use. */
export interface ModelTarget {
  model?: string | null;
  baseURL?: string | null;
}

/** Whether a call goes to Anthropic: a model whose name has `claude` or starts
 *  with `anthropic` (OpenRouter, Bedrock), or an address naming Anthropic
 *  (its API, Vertex's Anthropic models). */
export function callsAnthropic(target: ModelTarget): boolean {
  const model = (target.model ?? "").toLowerCase();
  const url = (target.baseURL ?? "").toLowerCase();
  return model.includes("claude") || model.startsWith("anthropic") || url.includes("anthropic");
}

/**
 * Call before every call to a model provider with the owner's own key, with
 * the model and address that call will use, read at run time: they come from
 * env.config, so any provider may be behind them. Throws FORBIDDEN as
 * assertAnthropicAllowed does when the call goes to Anthropic; any other call
 * passes. Where there is no request (a scheduled job), pass `null` for `ctx`:
 * a call to Anthropic is refused, any other passes.
 */
export function assertModelAllowed(ctx: { c: HonoContext } | null, target: ModelTarget, message?: string): void {
  if (callsAnthropic(target)) assertAnthropicAllowed(ctx, message);
}
