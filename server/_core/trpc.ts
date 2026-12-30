// teamily-mcp-protocol: 2 -- platform MCP: replays refused through the site's nonce table, the
// platform's own refusals marked data.platformGate. Read at publish (platform_upgrade.declared_protocol);
// keep it in a file you change only while the file still does both.
import { AsyncLocalStorage } from "node:async_hooks";
import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import type { AppContext } from "./context";
import { hasSqlState, PlatformGateError } from "./operator";
import { readOnlyCall, refuseInReadOnly } from "./read-only";
import { redactForLog } from "./db-errors";

// Re-exported: tests and callers have always imported it from here.
export { redactForLog };

/** All a client ever learns about an unhandled server failure. */
export const OPAQUE_SERVER_ERROR = "Something went wrong. Please try again.";

/** Read by the MCP catalog export (mcp-catalog.ts). `access` is set by the
 *  builders below; a procedure may add `description` with `.meta({ description })`,
 *  and a query that writes MUST say so with `.meta({ writes: true })`. */
/** The MCP a procedure belongs to, when it was written for one (AGENT.md › MCP sets). */
export interface McpSetMeta {
  /** Stable id: lowercase letters, digits and "-". "default" is the one the platform asks for. */
  set: string;
  /** What the site's people call it, in the site's language. */
  name: string;
  /** The request it was made from, in the requester's words. */
  ask?: string;
}

export interface ProcedureMeta {
  access?: "public" | "protected" | "admin";
  description?: string;
  writes?: boolean;
  mcp?: McpSetMeta;
}

const SET_KEY = /^[a-z0-9][a-z0-9-]{0,39}$/;

// One line, no control characters, bounded: a set's name and request are
// shown on pages and handed back to the agent.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g;
const oneLine = (text: unknown, limit: number) =>
  typeof text === "string"
    ? text.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim().slice(0, limit)
    : "";

/** The MCP set a procedure's meta names, cleaned; undefined for none or a
 *  malformed one, which leaves the procedure in no MCP. The catalog export and
 *  the call gate below both read a procedure's set through this, so a
 *  procedure the platform lists in no set never calls others as one. */
export function setOf(meta: McpSetMeta | undefined): McpSetMeta | undefined {
  if (!meta || typeof meta.set !== "string" || !SET_KEY.test(meta.set)) return undefined;
  const name = oneLine(meta.name, 40);
  if (!name) return undefined;
  const ask = oneLine(meta.ask, 500);
  return ask ? { set: meta.set, name, ask } : { set: meta.set, name };
}

// tRPC's default formatter copies `error.message` straight onto the wire. For a
// TRPCError you threw on purpose that is exactly right — the message was
// written for the user. For anything that merely ESCAPED a procedure it is a
// leak: Drizzle's failure message is `Failed query: <the whole INSERT>\nparams:
// <every bound value>`, so a duplicate signup used to answer 500 with the SQL
// and the bcrypt password hash in it, which the signup form then printed on the
// page (2026-08-26, auth.signup on a published app).
//
// Translate expected failures in your router (see `authRouter`/`filesRouter` in
// routers.ts) — a CONFLICT/BAD_REQUEST you raise keeps its message. This is only
// the floor under the ones nobody translated.

/** What a platform MCP call reads off an error besides its code and message:
 *  `platformGate`, one of this _core's own refusals (PlatformGateError), and
 *  `inputIssues`, the input schema's issues (zod's) when the input refused the
 *  call. Both come before the procedure's code, so the platform knows nothing
 *  ran and may let the caller correct and resend; a procedure's own error says
 *  neither, since it may have written first. A plain client ignores both. */
export function platformErrorData(data: Record<string, unknown>, error: TRPCError): Record<string, unknown> {
  if (error instanceof PlatformGateError) return { ...data, platformGate: true };
  const issues = (error.cause as { issues?: unknown } | undefined)?.issues;
  if (error.code === "BAD_REQUEST" && Array.isArray(issues) && issues.length > 0) {
    return { ...data, inputIssues: issues };
  }
  return data;
}

// Untrusted input goes through superjson before zod sees it, and superjson's
// input `meta` is a set of instructions it executes on the JSON: "turn the
// value at path P into type T" (`values`) and "make path Q point at the object
// at path P" (`referentialEqualities`). Executed blindly, a few bytes of them
// cost far more than the body they arrive in:
//   - A path into a Set or Map is resolved by walking its iterator from the
//     start: thousands of paths into one big Set is O(n²) in ONE synchronous
//     call (245 KB blocked the event loop for over a second, 2026-12 audit).
//   - A path is WRITTEN, not looked up: `tags.10000000` on `tags: []` makes a
//     10,000,001-slot array. A 69-byte request into `z.array(z.string())`
//     took 2 GB, and zod's error listing every hole was itself 204 MB.
//   - `referentialEqualities` chains (d1.0 = d1.1 = d0, d2.0 = d2.1 = d1, …)
//     build a graph with 2^N leaves: 1.3 KB of input echoed back as 50 MB.
// (2026-12 review.) So, before superjson runs:
//   1. `referentialEqualities` is dropped. A superjson client already puts
//      a full copy of every shared object in `json`, each copy with its own
//      `values` annotations, so only object identity is lost, never a value.
//   2. Every `values` path must point at a value that is already in `json`,
//      which is the only kind a real client ever sends.
//   3. Set and Map are refused: app inputs are zod-validated JSON shapes.
//   4. At most MAX_INPUT_META_NODES annotation nodes.
// After that superjson only re-types values that exist: decode is linear in
// the body (which index.ts caps). Output keeps full superjson.
const MAX_INPUT_META_NODES = 2000;

type InputPayload = { json?: unknown; meta?: { values?: unknown; v?: unknown; [k: string]: unknown } | null };

/** Splits a path exactly as superjson's parsePath does: `.` separates
 *  segments and `\.` is a literal dot; from meta v1 on, `\\` is a literal
 *  backslash and any other escape is invalid (v0 keeps other backslashes). */
function parseMetaPath(path: string, legacy: boolean): string[] | null {
  const segs: string[] = [];
  let seg = "";
  for (let i = 0; i < path.length; i++) {
    const ch = path[i];
    const next = path[i + 1];
    if (ch === "\\" && next === ".") {
      seg += ".";
      i++;
    } else if (ch === "\\" && !legacy) {
      if (next !== "\\") return null; // superjson throws on these too
      seg += "\\";
      i++;
    } else if (ch === ".") {
      segs.push(seg);
      seg = "";
    } else seg += ch;
  }
  segs.push(seg);
  return segs;
}

/** True when `segs` names a value that already exists in `json`: own keys of
 *  plain objects, in-bounds canonical indexes of arrays. Nothing is created. */
function resolvesInJson(json: unknown, segs: string[]): boolean {
  let cur = json;
  for (const seg of segs) {
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9]\d*)$/.test(seg) || Number(seg) >= cur.length) return false;
      cur = cur[Number(seg)];
    } else if (cur !== null && typeof cur === "object" && Object.hasOwn(cur, seg)) {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return false;
    }
  }
  return true;
}

/** Throws BAD_REQUEST unless superjson input meta only re-types values that
 *  exist in `json` (see above). `referentialEqualities` is ignored here: the
 *  caller drops it. */
export function assertSafeInputMeta(payload: unknown): void {
  const { json, meta } = (payload ?? {}) as InputPayload;
  if (meta === undefined || meta === null) return;
  const reject = (why: string): never => {
    throw new TRPCError({ code: "BAD_REQUEST", message: `unsupported input encoding: ${why}` });
  };
  // superjson parses paths the old way when meta has no `v` (or v < 1); mirror it
  // so the check reads every path exactly as the decoder will.
  const legacy = ((meta.v ?? 0) as number) < 1;

  let nodes = 0;
  const count = () => {
    if (++nodes > MAX_INPUT_META_NODES) reject("too many annotations");
  };
  // A `values` tree is [typeName, children?] or just children, where children
  // maps a path (relative to this node) to another tree.
  const walkTree = (tree: unknown, at: string[]) => {
    count();
    if (Array.isArray(tree)) {
      const [type, children] = tree as unknown[];
      if (type === "set" || type === "map") reject("Set and Map inputs are not accepted");
      if (typeof type !== "string" && !Array.isArray(type)) reject("malformed annotation");
      if (children !== undefined) walkChildren(children, at);
    } else {
      walkChildren(tree, at);
    }
  };
  const walkChildren = (children: unknown, at: string[]) => {
    if (children === null || typeof children !== "object" || Array.isArray(children)) {
      reject("malformed annotation");
    }
    for (const [key, sub] of Object.entries(children as Record<string, unknown>)) {
      count();
      const segs = parseMetaPath(key, legacy) ?? reject("malformed path");
      const path = [...at, ...segs];
      if (!resolvesInJson(json, path)) reject("annotation path is not in the input");
      walkTree(sub, path);
    }
  };
  if (meta.values !== undefined) walkTree(meta.values, []);
}

const guardedInput = {
  serialize: superjson.serialize.bind(superjson),
  deserialize: (payload: unknown) => {
    assertSafeInputMeta(payload);
    const p = payload as InputPayload;
    // Drop `referentialEqualities` (point 1 above); `json` already holds a copy.
    const meta = p.meta ? { ...p.meta, referentialEqualities: undefined } : p.meta;
    return superjson.deserialize({ ...p, meta } as Parameters<typeof superjson.deserialize>[0]);
  },
};

const t = initTRPC
  .context<AppContext>()
  .meta<ProcedureMeta>()
  .create({
    transformer: { input: guardedInput, output: superjson },
    errorFormatter({ shape, error }) {
      // tRPC adds `data.stack` whenever NODE_ENV isn't "production", and the dev
      // preview is public through share links: a 400 used to hand out absolute
      // server paths (2026-12 re-audit). The stack is in the server log already.
      const { stack: _stack, ...data } = shape.data;
      if (error.code !== "INTERNAL_SERVER_ERROR") return { ...shape, data: platformErrorData(data, error) };
      // eslint-disable-next-line no-console
      console.error("[trpc] unhandled error", redactForLog(error.cause ?? error)); // detail stays server-side
      return { ...shape, message: OPAQUE_SERVER_ERROR, data };
    },
  });

export const router = t.router;
export const middleware = t.middleware;

/** Marks this _core as able to take platform MCP calls (checked by the export). */
export const MCP_OPERATOR_READY = true;

// A platform MCP call to a query is a read: the platform let it through as one,
// possibly for a read-only token. So while it runs, everything it asks of the
// shared `db` (ctx.db is the same one), in the resolver or in any helper it
// calls, goes through a second handle on the same connection where each
// statement is its own READ ONLY transaction (readOnlyHandle): Postgres itself
// refuses a change, however the code spells it (a CTE written as raw SQL, a
// function that writes), which no list of method names can. The methods that
// can only write, and raw SQL (db.execute: a statement's text cannot be told
// apart), are still refused before anything is sent, so the caller reads why.
// A query declared `.meta({ writes: true })` is a write to the platform too and
// keeps its writes.
// Only the shared `db` is held this way: a client the app makes itself has the
// app's own credentials, and writes that are not to the database (files, other
// services) are not seen here.
// db is loaded lazily, as operator-user is, so this file stays loadable without it.
// The _core helpers that act (email, storage, outbound writes) read the same
// flag through read-only.ts.
const DB_WRITE_METHODS = ["insert", "update", "delete", "transaction", "batch"] as const;
const CTE_WRITE_METHODS = new Set<PropertyKey>(["insert", "update", "delete"]);
let writesGuarded: Promise<void> | undefined;

function refuseWrite(tool: string, what: string): never {
  throw new TRPCError({
    code: "FORBIDDEN",
    message: `${tool} was called through MCP as a read and tried to change data (${what}). A query that writes must declare .meta({ writes: true }).`,
  });
}

/** SQLSTATE read_only_sql_transaction: Postgres refusing a change inside a
 *  READ ONLY transaction. */
const READ_ONLY_VIOLATION = new Set(["25006"]);

/** The options drizzle passes neon-http with a statement. */
interface RowShape {
  arrayMode?: boolean;
  fullResults?: boolean;
}

interface NeonClient {
  (text: string, params?: unknown[], options?: object): unknown;
  query(text: string, params?: unknown[], options?: object): unknown;
  transaction(queries: unknown[], options?: object): Promise<unknown[]>;
}

interface PgConnection {
  query(...args: unknown[]): Promise<unknown>;
  release(destroy?: boolean): void;
}

interface PgPool {
  connect(): Promise<PgConnection>;
  query(...args: unknown[]): Promise<unknown>;
}

/** A second drizzle handle on the shared db's own connection, where every
 *  statement runs as its own READ ONLY transaction, so the database refuses
 *  any change. Per statement, never a session setting: behind a
 *  transaction-mode pooler a session's setting stays on a connection the next
 *  client gets. undefined for a db that is neither of the two drivers the
 *  template ships (a test's stand-in, a driver the app swapped in): the method
 *  guards below are then all that holds a read. */
export async function readOnlyHandle(db: object): Promise<Record<PropertyKey, unknown> | undefined> {
  const client = (db as { $client?: unknown }).$client;
  const schema = (db as { _?: { fullSchema?: Record<string, unknown> } })._?.fullSchema;
  if (typeof client === "function" && typeof (client as Partial<NeonClient>).transaction === "function") {
    // neon-http: a statement is one HTTP request; sent as a transaction of one, READ ONLY.
    // The request is a POST, which guardFetch lets through only from here.
    const neon = client as NeonClient;
    // Only what drizzle itself hands the driver, built statements and the shape
    // of their rows, goes into that request: a callback would run the app's code
    // inside readOnlyStatement, and fetchOptions would replace the request's
    // headers, Neon-Batch-Read-Only among them. Still a backstop: neon prepares
    // the statements' parameters (toPostgres) in there too.
    const send = (queries: unknown, options?: RowShape) => {
      if (!Array.isArray(queries)) {
        refuseInReadOnly("build a transaction with a callback");
        throw new TypeError("the read-only handle takes a list of statements, not a callback");
      }
      const { arrayMode, fullResults } = options ?? {};
      return readOnlyStatement.run(true, () => neon.transaction(queries, { arrayMode, fullResults, readOnly: true }));
    };
    const query = async (text: string, params?: unknown[], options?: RowShape) =>
      (await send([neon.query(text, params)], options))[0];
    const readOnly = Object.assign(query, { query, transaction: send });
    const { drizzle } = await import("drizzle-orm/neon-http");
    return drizzle({ client: readOnly as never, schema }) as unknown as Record<PropertyKey, unknown>;
  }
  const pool = client as Partial<PgPool> | undefined | null;
  if (pool && typeof pool.connect === "function" && typeof pool.query === "function") {
    // node-postgres: a connection of the app's own pool for the one statement.
    const readOnly = {
      async query(...args: unknown[]) {
        const connection = await (pool as PgPool).connect();
        let broken = false;
        try {
          await connection.query("BEGIN TRANSACTION READ ONLY");
          const result = await connection.query(...args);
          await connection.query("COMMIT");
          return result;
        } catch (error) {
          await connection.query("ROLLBACK").catch(() => {
            broken = true; // not handed back to the pool mid-transaction
          });
          throw error;
        } finally {
          connection.release(broken);
        }
      },
    };
    const { drizzle } = await import("drizzle-orm/node-postgres");
    return drizzle({ client: readOnly as never, schema }) as unknown as Record<PropertyKey, unknown>;
  }
  return undefined;
}

function refuseRawSql(tool: string): never {
  throw new TRPCError({
    code: "FORBIDDEN",
    message: `${tool} was called through MCP as a read and ran raw SQL (db.execute), which a read may not: it cannot be told apart from a write. Use the query builder, or declare .meta({ writes: true }).`,
  });
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Set while the read-only handle sends one of its own statements. neon-http
 *  sends every statement over fetch as a POST, which guardFetch would refuse;
 *  this one is a READ ONLY transaction, so the database refuses any change it
 *  carries. Only readOnlyHandle sets it, around the driver's own request. */
const readOnlyStatement = new AsyncLocalStorage<true>();

/** While a call may only read, fetch reads only: anything else is refused
 *  before it leaves, but the read-only handle's own statements
 *  (readOnlyStatement). Wrapped once; outside such a call it is the plain fetch.
 *  A backstop, not a boundary: a library that kept the original fetch when it
 *  loaded goes around it. _core/fetch.ts is the guard that always holds.
 *  Exported for trpc.read-only.test.ts. */
export function guardFetch(): void {
  const original = globalThis.fetch as typeof fetch & { readOnlyGuarded?: true };
  if (typeof original !== "function" || original.readOnlyGuarded) return;
  const guarded = ((input: RequestInfo | URL, init?: RequestInit) => {
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (!READ_METHODS.has(method) && readOnlyStatement.getStore() === undefined) {
      refuseInReadOnly(`send a ${method} request`);
    }
    return original(input, init);
  }) as typeof fetch & { readOnlyGuarded?: true };
  guarded.readOnlyGuarded = true;
  globalThis.fetch = guarded;
}

/** Parts of a drizzle db that a read must take whole from the read-only handle:
 *  the relational API, and the ways down to the connection itself (`_` holds
 *  the session too). Never wrapped as methods: neon-http's $client is a
 *  function with query() and transaction() on it, which a wrapper would lose
 *  for every later request. */
const READ_ONLY_PARTS: readonly string[] = ["query", "$client", "session", "_"];

function methodsOf(target: object): string[] {
  const names = new Set<string>();
  for (let at: object | null = target; at && at !== Object.prototype; at = Object.getPrototypeOf(at)) {
    for (const name of Object.getOwnPropertyNames(at)) {
      if (name !== "constructor" && typeof (target as Record<string, unknown>)[name] === "function") names.add(name);
    }
  }
  return [...names];
}

function guardWrites(): Promise<void> {
  writesGuarded ??= (async () => {
    const forget = (error: unknown): never => {
      writesGuarded = undefined; // a failed load is retried by the next call, not kept
      throw error;
    };
    const { db } = await import("./db").catch(forget);
    const readOnly = await readOnlyHandle(db as object).catch(forget);
    // Not said under a test runner: a test's stand-in db is expected to be neither.
    if (!readOnly && process.env.NODE_ENV !== "test") {
      // eslint-disable-next-line no-console
      console.warn("[mcp] the shared db is not one of the template's drivers: MCP reads are held by method only");
    }
    const target = db as unknown as Record<string, unknown>;
    const wrapped = new Set<string>();
    const wrap = (name: string, guard: (tool: string, result: () => unknown, args: unknown[]) => unknown) => {
      const original = target[name];
      if (typeof original !== "function") return;
      wrapped.add(name);
      target[name] = function guarded(this: unknown, ...args: unknown[]) {
        const call = () => (original as (...a: unknown[]) => unknown).apply(this, args);
        const tool = readOnlyCall.getStore();
        return tool === undefined ? call() : guard(tool, call, args);
      };
    };
    for (const name of DB_WRITE_METHODS) wrap(name, (tool) => refuseWrite(tool, `db.${name}`));
    wrap("execute", (tool) => refuseRawSql(tool));
    const through = (name: string, call: () => unknown, args: unknown[]) =>
      readOnly ? (readOnly[name] as (...a: unknown[]) => unknown)(...args) : call();
    // db.with(cte) hands back a builder of its own: its reads stay, its writes are refused.
    wrap("with", (tool, call, args) =>
      new Proxy(through("with", call, args) as object, {
        get(builder, key, receiver) {
          if (CTE_WRITE_METHODS.has(key)) return () => refuseWrite(tool, `db.with(…).${String(key)}`);
          return Reflect.get(builder, key, receiver);
        },
      }),
    );
    if (readOnly) {
      // Everything else a read asks of db is answered by the read-only handle.
      for (const name of methodsOf(target)) {
        if (!wrapped.has(name) && !READ_ONLY_PARTS.includes(name) && typeof readOnly[name] === "function") {
          wrap(name, (_tool, call, args) => through(name, call, args));
        }
      }
      for (const name of READ_ONLY_PARTS) {
        if (!(name in target) || !(name in readOnly)) continue;
        let own = target[name];
        Object.defineProperty(target, name, {
          configurable: true,
          enumerable: true,
          get: () => (readOnlyCall.getStore() === undefined ? own : readOnly[name]),
          set: (value: unknown) => {
            own = value;
          },
        });
      }
    }
    guardFetch();
  })();
  return writesGuarded;
}

/** Set while the procedure a platform MCP call was signed for runs; ``set``:
 *  whether it belongs to an MCP set. A procedure reached while it is set is one
 *  the signed procedure called (callerFor), which only a set's procedure may. */
const signedCall = new AsyncLocalStorage<{ set: boolean }>();

/** A called procedure's failure, as the signed call's: the signed procedure may
 *  have done things before it called, so a gate refusal or input issues of the
 *  called one must not tell the platform that nothing ran (platformErrorData).
 *  Any other error stays as the called procedure raised it. */
function calledError(path: string, error: TRPCError): TRPCError {
  const issues = (error.cause as { issues?: unknown } | undefined)?.issues;
  if (!(error instanceof PlatformGateError) && !Array.isArray(issues)) return error;
  return new TRPCError({ code: error.code, message: `${path}: ${error.message}` });
}

/** A platform MCP call reaches only the one procedure its signature names (and,
 *  when that one belongs to an MCP set, what it calls), and a query reached
 *  that way cannot write, through anything it calls either. */
const base = t.procedure.use(async ({ ctx, path, type, meta, next }) => {
  if (!ctx.operator) return next();
  const run = async () => {
    // A read reaches no procedure that changes data, through anything it calls:
    // refused before it starts, so nothing it would do (mail, a payment) happens.
    if (type === "mutation" || meta?.writes === true) {
      refuseInReadOnly(`call ${path}, which changes data`);
      return next();
    }
    await guardWrites();
    return readOnlyCall.run(path, async () => {
      const result = await next();
      // A change the method guards did not see, refused by the database itself.
      if (!result.ok && hasSqlState(result.error, READ_ONLY_VIOLATION)) refuseWrite(path, "the database refused the statement");
      return result;
    });
  };
  const within = signedCall.getStore();
  if (within === undefined) {
    // The signed procedure itself: refused here, its code has not run.
    if (path !== ctx.operator.toolId) {
      throw new PlatformGateError("FORBIDDEN", "Not the procedure this call was signed for");
    }
    return signedCall.run({ set: setOf(meta?.mcp) !== undefined }, run);
  }
  if (!within.set) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `Not the procedure this call was signed for: ${ctx.operator.toolId} belongs to no MCP set, so it cannot call ${path}`,
    });
  }
  const result = await run();
  if (!result.ok) throw calledError(path, result.error);
  return result;
});

/** Open to anyone. */
export const publicProcedure = base.meta({ access: "public" });

/** Requires an authenticated user; narrows ctx.user to non-null for downstream
 *  middleware/procedures. Inlined into .use() (not via a standalone middleware())
 *  so the ctx narrowing actually chains — a standalone middleware re-infers its
 *  input ctx from the root, where user is nullable. A platform MCP call is never
 *  a signed-in customer, so it is refused here. */
export const protectedProcedure = base.meta({ access: "protected" }).use(({ ctx, next }) => {
  if (ctx.operator) {
    throw new PlatformGateError("FORBIDDEN", "This procedure acts as a signed-in customer and cannot be called through MCP");
  }
  if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED" });
  return next({ ctx: { ...ctx, user: ctx.user } });
});

/** Requires role === 'admin', or a platform MCP call signed for this procedure.
 *  On the latter ctx.user is the calling member's stand-in account (a real
 *  users row named "<member> (MCP)", no password), so what the procedure
 *  records is recorded under that member. operator-user is imported here, not
 *  at the top: it loads ./db and ./env, and this file must stay loadable in an
 *  app's unit tests without either (test-caller.ts). The stand-in is upserted
 *  outside the read-only guard: making the caller's account is the platform's
 *  write, not the query's. */
export const adminProcedure = base.meta({ access: "admin" }).use(async ({ ctx, next }) => {
  if (ctx.operator) {
    const operator = ctx.operator;
    const { ensureOperatorUser } = await import("./operator-user");
    const user = await readOnlyCall.exit(() => ensureOperatorUser(operator));
    return next({ ctx: { ...ctx, user } });
  }
  if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED" });
  if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
  return next({ ctx: { ...ctx, user: ctx.user } });
});
