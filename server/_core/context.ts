// teamily-mcp-protocol: 2 -- platform MCP: replays refused through the site's nonce table, the
// platform's own refusals marked data.platformGate. Read at publish (platform_upgrade.declared_protocol);
// keep it in a file you change only while the file still does both.
import type { Context as HonoContext } from "hono";
import { TRPCError } from "@trpc/server";
import { db } from "./db";
import { authProvider } from "./auth";
import {
  NONCE_TABLE,
  OPERATOR_HEADER,
  PlatformGateError,
  SIGNATURE_HEADER,
  firstUseInStore,
  parseKeys,
  replayGuard,
  verifyOperator,
  type Operator,
} from "./operator";

// tRPC request context. Carries the Hono context (for cookie writes in auth
// mutations), the db handle, the resolved user (null if anonymous) and, for a
// platform MCP call, the operator the platform signed for (user stays null
// here; adminProcedure puts the member's stand-in account in it).
export async function createContext(c: HonoContext) {
  const operator = await operatorFrom(c);
  const user = operator ? null : await authProvider().getSession(c);
  return { c, db, user, operator };
}

const firstUseHere = replayGuard();
let storeMissingSaid = false;

/** Each signature is taken once by the whole site: the nonce table, which every
 *  instance of the site shares. Only an app the platform has not yet given the
 *  table falls back to this instance's memory, where another instance could
 *  still accept the same call within the minute. A check that cannot be made
 *  refuses the call; the platform reads that refusal as "nothing ran". */
async function firstUse(operator: Operator, now: number): Promise<boolean> {
  let stored: boolean | null;
  try {
    stored = await firstUseInStore((query) => db.execute(query), operator, now);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("[mcp] replay check failed", error);
    throw new PlatformGateError("UNAUTHORIZED", "This platform call could not be checked for replay");
  }
  if (stored === false) return false;
  if (stored === null && !storeMissingSaid) {
    storeMissingSaid = true;
    // eslint-disable-next-line no-console
    console.warn(`[mcp] ${NONCE_TABLE} is missing: replays are refused per instance only, until the next publish`);
  }
  // Remembered here whatever the table said: it can come (the platform makes it
  // at a publish) or go within the minute a signature is good for.
  return firstUseHere(operator, now);
}

/** The signed operator, null when the request carries no operator header. A
 *  header that does not verify, or one already received, is refused rather
 *  than treated as anonymous. */
async function operatorFrom(c: HonoContext): Promise<Operator | null> {
  const header = c.req.header(OPERATOR_HEADER);
  if (!header) return null;
  const query = new URL(c.req.url).searchParams;
  // tRPC makes one context for a whole batch, so the signature would be taken
  // once and the procedure it names run as often as the batch lists it. The
  // platform never sends one.
  if (query.get("batch") === "1") {
    throw new PlatformGateError("FORBIDDEN", "A platform call is signed for one procedure call, not a batch");
  }
  const payload = c.req.method === "GET" ? (query.get("input") ?? "") : await c.req.raw.clone().text();
  const now = Math.floor(Date.now() / 1000);
  const operator = verifyOperator({
    header,
    signature: c.req.header(SIGNATURE_HEADER),
    payload,
    projectId: process.env.TEAMILY_PROJECT_ID ?? "",
    keys: parseKeys(process.env.TEAMILY_MCP_KEYS),
    now,
  });
  if (!operator) throw new PlatformGateError("UNAUTHORIZED", "Invalid platform signature");
  if (!(await firstUse(operator, now))) {
    // Not a gate: the first delivery of this call may have run.
    throw new TRPCError({ code: "UNAUTHORIZED", message: "This platform call was already received" });
  }
  return operator;
}

export type AppContext = Awaited<ReturnType<typeof createContext>>;
