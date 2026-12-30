// Helpers for the procedures of an MCP set (AGENT.md › MCP sets). Platform
// file: the agent does not edit _core.
import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { AppContext } from "./context";

/** The type a set calls the site through: routers.ts alone. Left to be
 *  inferred, it would come from the router the sets are part of, so a set's
 *  type would depend on itself and the app's typecheck fail in _core. */
type SiteRouter = (typeof import("../routers"))["appRouter"];
type SiteCaller = ReturnType<SiteRouter["createCaller"]>;

// A plan is plain JSON: keys sorted, a Date as its ISO string, and anything
// JSON cannot say (undefined, a function, BigInt, NaN) refused rather than
// silently dropped, so two different plans never hash alike.
function canonical(value: unknown, at: string): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${at} is not a finite number`);
    return value;
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item, i) => canonical(item, `${at}[${i}]`));
  if (typeof value === "object") {
    // A Set, a Map or a promise has no keys of its own: each would read as {},
    // whatever it holds.
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(`${at} is a ${value.constructor?.name || "class instance"}: a plan holds only JSON values`);
    }
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonical(record[key], `${at}.${key}`)]));
  }
  throw new TypeError(`${at} is ${typeof value}: a plan holds only JSON values`);
}

/** The plan's id: SHA-256 of its canonical JSON. */
export function planId(plan: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(plan, "plan"))).digest("hex");
}

/** Execute only the plan that was previewed: the plan worked out again now
 *  must have the id the preview returned. */
export function checkPlan(previewed: string, plan: unknown): void {
  if (planId(plan) !== previewed) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "The situation changed since the preview. Preview again before executing.",
    });
  }
}

/** The site's own procedures, called as part of this same request (and, for an
 *  MCP call, as part of the call it was signed for). The sets are there too when
 *  it runs, but not in its type (SiteCaller): what two of a set's procedures
 *  share goes in a function both call. Imported lazily: routers.ts and the sets
 *  import the procedures that call this. */
export async function callerFor(ctx: AppContext): Promise<SiteCaller> {
  const { appRouter } = await import("./app-router");
  return appRouter.createCaller(ctx);
}
