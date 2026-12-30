// teamily-mcp-protocol: 2 -- platform MCP: replays refused through the site's nonce table, the
// platform's own refusals marked data.platformGate. Read at publish (platform_upgrade.declared_protocol);
// keep it in a file you change only while the file still does both.
// Platform MCP calls. The platform checks the caller's token, permissions and
// the exposure switch, then forwards ONE procedure call signed with this site's
// key (TEAMILY_MCP_KEYS, injected like JWT_SECRET). This file verifies that
// signature and describes the member's stand-in account; trpc.ts lets the call
// reach the one procedure it names, as that account (operator-user.ts).
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { sql, type SQL } from "drizzle-orm";

/** A refusal from one of this _core's own gates (the signature, the procedure
 *  the call was signed for, the member's stand-in account), raised before the
 *  procedure's code: trpc.ts marks it `data.platformGate` on the wire, which the
 *  platform reads as "nothing ran" and may let the caller correct and resend.
 *  Never for a refusal a procedure raises itself (it may have written first),
 *  and never for a replay: its first delivery may have run. */
export class PlatformGateError extends TRPCError {
  readonly platformGate = true;
  constructor(code: "UNAUTHORIZED" | "FORBIDDEN", message: string) {
    super({ code, message });
  }
}

/** Whether an error, or what caused it a few levels down (tRPC and drizzle
 *  each wrap the driver's), carries one of these SQLSTATEs. */
export function hasSqlState(error: unknown, states: ReadonlySet<string>): boolean {
  let at: unknown = error;
  for (let depth = 0; at && depth < 8; depth += 1) {
    const { code, cause } = at as { code?: unknown; cause?: unknown };
    if (typeof code === "string" && states.has(code)) return true;
    at = cause;
  }
  return false;
}

export interface OperatorSubject {
  type?: string;
  account_id?: string;
  name?: string;
}

export interface Operator {
  source: "teamily-mcp";
  subject: OperatorSubject;
  keyId: string;
  toolId: string;
  requestId: string;
  /** The platform's one-time id for this call (claims.jti). */
  nonce: string;
  /** Unix seconds after which the signature is no longer accepted. */
  expiresAt: number;
}

interface Claims {
  iss: string;
  aud: string;
  subject: OperatorSubject;
  key_id: string;
  tool_id: string;
  request_id: string;
  iat: number;
  exp: number;
  body_sha256: string;
  kid: string;
  jti: string;
}

const CLOCK_SKEW_SECONDS = 5;
/** The platform signs for a minute (signing.CLAIMS_TTL_SECONDS, which a
 *  platform test pins to this); a claim set good for longer did not come from it. */
const MAX_CLAIMS_TTL_SECONDS = 60;
export const OPERATOR_HEADER = "x-teamily-operator";
export const SIGNATURE_HEADER = "x-teamily-signature";
/** Stand-in accounts live under this domain. `.invalid` is reserved (RFC 2606),
 *  so no real address collides. */
export const OPERATOR_EMAIL_DOMAIN = "mcp.teamily.invalid";
const OPERATOR_EMAIL_HEX_LENGTH = 32;
const FALLBACK_NAME = "Teamily member";
const CJK = /[぀-ヿ㐀-鿿가-힯]/;

/** `kid:secret,kid:secret` → Map. */
export function parseKeys(raw: string | undefined): Map<string, string> {
  const keys = new Map<string, string>();
  for (const pair of (raw ?? "").split(",")) {
    const at = pair.indexOf(":");
    if (at > 0) keys.set(pair.slice(0, at), pair.slice(at + 1));
  }
  return keys;
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Whether every claim has the shape the checks below assume. A missing or
 *  mistyped one must be a refusal, not a comparison with NaN that nobody sees
 *  fail: a check that cannot be made is "no". The platform's own verifier
 *  (signing.well_formed) refuses the same shapes. */
export function wellFormed(claims: unknown): claims is Claims {
  if (typeof claims !== "object" || claims === null || Array.isArray(claims)) return false;
  const c = claims as Partial<Record<keyof Claims, unknown>>;
  for (const name of ["iss", "aud", "jti", "key_id", "tool_id", "request_id", "body_sha256", "kid"] as const) {
    if (!text(c[name])) return false;
  }
  if (!finite(c.iat) || !finite(c.exp) || c.exp < c.iat || c.exp - c.iat > MAX_CLAIMS_TTL_SECONDS) return false;
  return c.subject === undefined || (typeof c.subject === "object" && c.subject !== null && !Array.isArray(c.subject));
}

export function verifyOperator(input: {
  header: string | undefined;
  signature: string | undefined;
  payload: string;
  projectId: string;
  keys: Map<string, string>;
  now: number;
}): Operator | null {
  const { header, signature } = input;
  if (!header || !signature?.startsWith("v1=")) return null;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!wellFormed(claims)) return null;
  const secret = input.keys.get(claims.kid);
  if (!secret) return null;
  const expected = createHmac("sha256", secret).update(header).digest();
  const given = Buffer.from(signature.slice(3), "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (claims.iss !== "teamily" || claims.aud !== input.projectId) return null;
  if (input.now < claims.iat - CLOCK_SKEW_SECONDS || input.now > claims.exp) return null;
  if (createHash("sha256").update(input.payload).digest("hex") !== claims.body_sha256) return null;
  return {
    source: "teamily-mcp",
    subject: claims.subject ?? {},
    keyId: claims.key_id,
    toolId: claims.tool_id,
    requestId: claims.request_id,
    nonce: claims.jti,
    expiresAt: claims.exp,
  };
}

/** Where the site keeps every signature it has taken (claims.jti), until the
 *  signature itself expires. The platform makes the table at publish, beside
 *  the app's own migrations: the runtime role may not create tables. */
export const NONCE_TABLE = "teamily_mcp_nonces";
/** undefined_table, insufficient_privilege: the platform has not (fully) given
 *  this app the table yet, which the next publish does. */
const TABLE_NOT_GIVEN = new Set(["42P01", "42501"]);

/** How many expired rows one call clears at most. Calls arrive at most as fast
 *  as they expire, so a small batch per call keeps up; it never scans the
 *  table, and two calls at once clear different rows (SKIP LOCKED). */
const EXPIRED_PER_CALL = 50;

/** Whether this call's nonce is new to the site, every instance of it: the row
 *  is inserted, or is found there already. The same statement drops a few of
 *  the rows whose signature has expired, oldest first through the expires_at
 *  index the platform makes beside the table, so it stays about a minute of
 *  calls. null when the table is not there, or not granted (an app published
 *  before the platform made it), so the caller may fall back to replayGuard;
 *  any other failure is thrown, since a call that could not be checked must
 *  not run. */
export async function firstUseInStore(
  execute: (query: SQL) => Promise<unknown>,
  operator: Operator,
  now: number,
): Promise<boolean | null> {
  const table = sql.identifier(NONCE_TABLE);
  const query = sql`WITH gone AS (DELETE FROM ${table} WHERE jti IN (
      SELECT jti FROM ${table} WHERE expires_at < to_timestamp(${now})
      ORDER BY expires_at LIMIT ${EXPIRED_PER_CALL} FOR UPDATE SKIP LOCKED))
    INSERT INTO ${table} (jti, expires_at) VALUES (${operator.nonce}, to_timestamp(${operator.expiresAt}))
    ON CONFLICT (jti) DO NOTHING RETURNING jti`;
  let result: unknown;
  try {
    result = await execute(query);
  } catch (error) {
    if (hasSqlState(error, TABLE_NOT_GIVEN)) return null;
    throw error;
  }
  // node-postgres answers a QueryResult, neon-http an object with rows too; a
  // driver handing back the bare rows is read the same way.
  const rows = Array.isArray(result) ? result : ((result as { rows?: unknown[] } | null)?.rows ?? []);
  return rows.length > 0;
}

/** A signature is good for a minute; within it, each call's nonce is taken
 *  once, so a request captured on the way cannot be sent again. Per instance,
 *  the fallback while an app has no nonce table (firstUseInStore): the
 *  platform never retries, and the minute bounds what one other instance of
 *  the site could still accept. */
const MAX_REMEMBERED_NONCES = 10_000;

export function replayGuard(): (operator: Operator, now: number) => boolean {
  // Insertion order is expiry order: every signature lives the same minute.
  const seen = new Map<string, number>();
  return (operator, now) => {
    for (const [nonce, expiresAt] of seen) {
      if (expiresAt >= now) break;
      seen.delete(nonce);
    }
    if (seen.has(operator.nonce)) return false;
    if (seen.size >= MAX_REMEMBERED_NONCES) seen.delete(seen.keys().next().value as string);
    seen.set(operator.nonce, operator.expiresAt);
    return true;
  };
}

export function isOperatorEmail(email: string): boolean {
  return email.toLowerCase().endsWith(`@${OPERATOR_EMAIL_DOMAIN}`);
}

/** The users row standing in for the member behind a platform MCP call.
 *  `secret` is the site's JWT_SECRET: the address is an HMAC of the account, so
 *  nobody outside the site can sign up with it first and block the member. */
export function operatorUserValues(
  operator: Operator,
  secret: string,
): {
  email: string;
  name: string;
  role: "admin";
  passwordHash: null;
} {
  const account = (operator.subject.account_id ?? "").trim().toLowerCase();
  if (!account) throw new Error("A platform MCP call must name the member's account");
  if (!secret) throw new Error("A stand-in address needs the site secret");
  const handle = createHmac("sha256", secret)
    .update(`mcp-operator:${account}`)
    .digest("hex")
    .slice(0, OPERATOR_EMAIL_HEX_LENGTH);
  const name = operator.subject.name?.trim() || FALLBACK_NAME;
  return {
    email: `member-${handle}@${OPERATOR_EMAIL_DOMAIN}`,
    name: CJK.test(name) ? `${name}（MCP）` : `${name} (MCP)`,
    role: "admin",
    passwordHash: null,
  };
}
