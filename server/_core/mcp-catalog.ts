// The site's procedure catalog for the platform's MCP page. Run at publish:
//   pnpm exec tsx server/_core/mcp-catalog.ts
// It prints one line, `@@MCP_CATALOG@@<json>`, which the platform stores with
// the release. auth.* and protectedProcedure (what a signed-in customer does
// for themselves) are never listed: MCP is for the site's own people.
// Descriptions come from `.meta({ description })`. A query that declares
// `.meta({ writes: true })`, or whose code visibly inserts, updates or deletes,
// or acts (ACTS: mail, payments, SMS) outside an MCP set, is flagged
// suspect_write and the platform treats it as a write; the scan is only a
// backstop for a missing declaration. Nothing here changes how a
// procedure runs. A set's procedure that calls one of the site's procedures
// the site no longer has (renamed or removed since) is exported with
// missing_calls, and the platform keeps it closed: called, it could only fail.
// Its calls are read across the set's files (server/mcp), through the
// functions there that hand out or take the caller.
import "dotenv/config";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { folderBreaches, markFolderBreaches, MCP_FOLDER } from "./mcp-folder";
import { setOf, type McpSetMeta, type ProcedureMeta } from "./trpc";

export interface CatalogRow {
  tool_id: string;
  kind: "query" | "mutation";
  access: "public" | "admin";
  description: string | null;
  code_hash: string;
  input_schema: unknown;
  attrs: {
    suspect_write?: true;
    mcp?: McpSetMeta;
    acts_on_read?: true;
    outside_folder?: string;
    missing_calls?: string[];
  };
}

// What a read must never reach for: the _core helpers that act, and the usual
// mail / payment / SMS libraries, however the code spells them (stripe,
// new Stripe(…)). Those libraries call out without the global fetch, so a
// read-only call's fetch guard never sees them: found in a set's read, it
// stays closed (acts_on_read); in any other query, the query is a write
// (suspect_write), opened only as one. A backstop for AGENT.md, like the
// write scan: a false alarm only asks for a write's confirmation.
const ACTS = /\b(?:sendEmail|storageCommit|storageDeleteOwned|storageDeleteAny|storageDeleteAnonymous|stripe|nodemailer|twilio|resend|sgMail|sendgrid)\b/i;

interface ProcedureDef {
  type: string;
  meta?: ProcedureMeta;
  inputs?: unknown[];
  resolver?: unknown;
}

// `<receiver>.insert(` / `.update(` / `.delete(`. Any receiver counts, a cast
// like `(ctx.db as X).delete(` included, except the in-memory collections and
// URL/header objects that share the method names: a false alarm only keeps a
// read from read-only tokens, a missed write would hand them one.
const WRITE_CALL = /([A-Za-z_$][\w$]*)?\s*\??\.\s*(?:insert|update|delete)\s*\(/g;
const NOT_A_TABLE = /(?:map|set|cache|params|headers|formdata|storage|seen|visited)$/i;

export function looksLikeWrite(source: string): boolean {
  for (const match of source.matchAll(WRITE_CALL)) {
    if (!match[1] || !NOT_A_TABLE.test(match[1])) return true;
  }
  return false;
}

// How a set's procedure reaches the site's procedures (AGENT.md › MCP sets):
// through the caller callerFor(ctx) gives. The code is read, not run, so the
// reading follows the ways a set is written: the caller kept under a name
// (`const api = await callerFor(ctx)`, `const { orders } = …`), called on the
// spot (`(await callerFor(ctx)).orders.list(…)`), handed out by a function of
// the set's files that returns it (`return (await callerFor(ctx)) as Shop`,
// written to give it a type), or handed to one of those functions that calls
// on it (`findOne(api, input)`). A call it cannot follow is not checked; the
// platform also notices one when the site answers that the procedure is gone.
// A transform may spell the import `(0, ns.callerFor)(ctx)` (vitest does; tsx
// at publish does not).
const MAX_MISSING_CALLS = 5;
/** How deep the reading follows the set's functions calling one another. */
const MAX_HELPER_DEPTH = 4;

interface Tok {
  kind: "id" | "num" | "str" | "punct";
  text: string;
}

/** Tokens with, for each, the bracket that pairs with it (-1 if none) and the
 *  innermost bracket it sits in (-1 at the top). */
interface Code {
  toks: Tok[];
  match: number[];
  parent: number[];
}

/** A function at the top of a set's file: its parameters (null where one is
 *  not a plain name) and its body (an arrow's expression as `return …`). */
interface SetFn {
  params: (string | null)[];
  body: Tok[];
}

/** The functions of the set's files a procedure may call by name, and which
 *  of them hand out the caller. */
export interface SetScope {
  fns: ReadonlyMap<string, SetFn>;
  wrappers: ReadonlySet<string>;
}

/** The scope a set's procedures are read in, by set key. */
export type SetScopes = (set: string) => SetScope;

/** A file of server/mcp as JavaScript: TypeScript's types stripped. */
export interface SetFile {
  file: string;
  code: string;
}

const NO_SCOPE: SetScope = { fns: new Map(), wrappers: new Set() };

// After these a `/` starts a regular expression and a `(` groups.
const BEFORE_EXPRESSION = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await",
]);
// Before a parenthesis these make it a statement's head, never a method's parameters.
const STATEMENT_HEADS = new Set(["if", "for", "while", "switch", "with", "catch", ...BEFORE_EXPRESSION]);
const DECLARES = new Set(["const", "let", "var"]);
const PUNCTS = [
  "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=", "=>", "?.", "==", "!=", "<=", ">=",
  "&&", "||", "??", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<", ">>",
];
const ID_START = /[A-Za-z_$\u0080-￿]/;
const ID_PART = /[\w$\u0080-￿]/;
const NUMBER_PART = /[\w.]/;
const DIGIT = /[0-9]/;
const SPACE = /\s/;
const SET_SOURCE = /\.(ts|tsx|mts)$/;
const SET_TEST = /\.test\.(ts|tsx|mts)$/;
const MODULE_EXTENSION = /\.(ts|tsx|mts|js|mjs)$/;
// `import { a, b as c } from "./x"` between the set's files.
const FOLDER_IMPORT = /\bimport\s*\{([^}]*)\}\s*from\s*["'](\.{1,2}\/[^"']+)["']/g;
const IMPORT_NAME = /^\s*([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/;
// A promise's own methods, never a router: `callerFor(ctx).then(…)`.
const PROMISE_METHODS = new Set(["then", "catch", "finally"]);

const isPunct = (tok: Tok | undefined, text: string): boolean => tok?.kind === "punct" && tok.text === text;
const isWord = (tok: Tok | undefined, text: string): boolean => tok?.kind === "id" && tok.text === text;
const isMember = (tok: Tok | undefined): boolean => isPunct(tok, ".") || isPunct(tok, "?.");
const declares = (tok: Tok | undefined): boolean => tok?.kind === "id" && DECLARES.has(tok.text);

function skipLine(src: string, i: number): number {
  const end = src.indexOf("\n", i);
  return end < 0 ? src.length : end;
}

function skipBlockComment(src: string, i: number): number {
  const end = src.indexOf("*/", i + 2);
  return end < 0 ? src.length : end + 2;
}

function skipString(src: string, i: number): number {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") j += 2;
    else if (c === quote) return j + 1;
    else if (c === "\n") return j;
    else j += 1;
  }
  return j;
}

/** Pass a template literal; ``i`` is just after its opening backtick. */
function skipTemplate(src: string, i: number): number {
  let j = i;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") j += 2;
    else if (c === "`") return j + 1;
    else if (c === "$" && src[j + 1] === "{") j = skipInterpolation(src, j + 2);
    else j += 1;
  }
  return j;
}

/** Pass the `}` closing a template's `${`; ``i`` is just inside it. */
function skipInterpolation(src: string, i: number): number {
  let depth = 0;
  let j = i;
  while (j < src.length) {
    const c = src[j];
    if (c === '"' || c === "'") j = skipString(src, j);
    else if (c === "`") j = skipTemplate(src, j + 1);
    else if (c === "/" && src[j + 1] === "/") j = skipLine(src, j);
    else if (c === "/" && src[j + 1] === "*") j = skipBlockComment(src, j);
    else if (c === "}" && depth === 0) return j + 1;
    else {
      if (c === "{") depth += 1;
      else if (c === "}") depth -= 1;
      j += 1;
    }
  }
  return j;
}

function skipRegex(src: string, i: number): number {
  let j = i + 1;
  let inClass = false;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "\n") return j;
    if (inClass) {
      if (c === "]") inClass = false;
    } else if (c === "[") inClass = true;
    else if (c === "/") {
      j += 1;
      while (j < src.length && ID_PART.test(src[j])) j += 1;
      return j;
    }
    j += 1;
  }
  return j;
}

function startsExpression(prev: Tok | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === "id") return BEFORE_EXPRESSION.has(prev.text);
  if (prev.kind !== "punct") return false;
  return prev.text !== ")" && prev.text !== "]" && prev.text !== "}";
}

/** JavaScript's tokens, enough to follow names and calls: a string, template
 *  or regular expression is one token with its text dropped; comments none. */
function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1] ?? "";
    if (SPACE.test(c)) {
      i += 1;
    } else if (c === "/" && next === "/") {
      i = skipLine(src, i);
    } else if (c === "/" && next === "*") {
      i = skipBlockComment(src, i);
    } else if (c === '"' || c === "'" || c === "`" || (c === "/" && startsExpression(out.at(-1)))) {
      i = c === "/" ? skipRegex(src, i) : c === "`" ? skipTemplate(src, i + 1) : skipString(src, i);
      out.push({ kind: "str", text: "" });
    } else if (ID_START.test(c)) {
      let j = i + 1;
      while (j < src.length && ID_PART.test(src[j])) j += 1;
      out.push({ kind: "id", text: src.slice(i, j) });
      i = j;
    } else if (DIGIT.test(c) || (c === "." && DIGIT.test(next))) {
      let j = i + 1;
      while (j < src.length && NUMBER_PART.test(src[j])) j += 1;
      out.push({ kind: "num", text: src.slice(i, j) });
      i = j;
    } else {
      // `a?.5:b` is a conditional, not optional chaining.
      const punct = PUNCTS.find((p) => src.startsWith(p, i) && !(p === "?." && DIGIT.test(src[i + 2] ?? ""))) ?? c;
      out.push({ kind: "punct", text: punct });
      i += punct.length;
    }
  }
  return out;
}

function codeOf(toks: Tok[]): Code {
  const match = Array.from({ length: toks.length }, () => -1);
  const parent = Array.from({ length: toks.length }, () => -1);
  const open: number[] = [];
  toks.forEach((tok, i) => {
    parent[i] = open.at(-1) ?? -1;
    if (tok.kind !== "punct") return;
    if (tok.text === "(" || tok.text === "[" || tok.text === "{") {
      open.push(i);
    } else if (tok.text === ")" || tok.text === "]" || tok.text === "}") {
      const opener = open.pop();
      if (opener === undefined) return;
      match[opener] = i;
      match[i] = opener;
      parent[i] = parent[opener];
    }
  });
  return { toks, match, parent };
}

/** The token ranges, end excluded, of what is between the bracket at ``open``
 *  and its pair, split at its own commas. */
function items(code: Code, open: number): [number, number][] {
  const close = code.match[open];
  const out: [number, number][] = [];
  let start = open + 1;
  for (let i = open + 1; i <= close; i++) {
    if (i < close && !isPunct(code.toks[i], ",")) {
      if (code.match[i] > i) i = code.match[i];
      continue;
    }
    if (start < i) out.push([start, i]);
    start = i + 1;
  }
  return out;
}

function paramNames(code: Code, open: number): (string | null)[] {
  return items(code, open).map(([from, to]) => {
    const [first, second] = [code.toks[from], code.toks[from + 1]];
    const plain = from + 1 === to || isPunct(second, "=") || isPunct(second, ":") || isPunct(second, "?");
    return first?.kind === "id" && plain ? first.text : null;
  });
}

/** The function that starts at ``at`` (`async`, `function`, or an arrow's
 *  parameters), or null when none does. */
function functionAt(code: Code, at: number): SetFn | null {
  const { toks, match } = code;
  let j = isWord(toks[at], "async") ? at + 1 : at;
  if (isWord(toks[j], "function")) {
    j += isPunct(toks[j + 1], "*") ? 2 : 1;
    if (toks[j]?.kind === "id") j += 1;
    const close = match[j];
    if (!isPunct(toks[j], "(") || close < j || !isPunct(toks[close + 1], "{") || match[close + 1] < 0) return null;
    return { params: paramNames(code, j), body: toks.slice(close + 2, match[close + 1]) };
  }
  let params: (string | null)[];
  if (isPunct(toks[j], "(") && match[j] > j) {
    params = paramNames(code, j);
    j = match[j] + 1;
  } else if (toks[j]?.kind === "id") {
    params = [toks[j].text];
    j += 1;
  } else {
    return null;
  }
  if (!isPunct(toks[j], "=>")) return null;
  j += 1;
  if (isPunct(toks[j], "{") && match[j] > j) return { params, body: toks.slice(j + 1, match[j]) };
  let end = j;
  while (end < toks.length && !isPunct(toks[end], ";") && !isPunct(toks[end], ",")) {
    if (match[end] >= 0 && match[end] < end) break; // the bracket the arrow sits in closes
    end = match[end] > end ? match[end] + 1 : end + 1;
  }
  return { params, body: [{ kind: "id", text: "return" }, ...toks.slice(j, end)] };
}

/** The functions declared at the top of a file: `function f`, `const f = …`. */
function topLevelFns(code: Code): Map<string, SetFn> {
  const fns = new Map<string, SetFn>();
  const { toks } = code;
  for (let i = 0; i < toks.length; i++) {
    if (code.parent[i] !== -1 || isMember(toks[i - 1])) continue;
    if (isWord(toks[i], "function")) {
      const name = toks[isPunct(toks[i + 1], "*") ? i + 2 : i + 1];
      const fn = functionAt(code, i);
      if (fn && name?.kind === "id") fns.set(name.text, fn);
    } else if (declares(toks[i]) && toks[i + 1]?.kind === "id" && isPunct(toks[i + 2], "=")) {
      const fn = functionAt(code, i + 3);
      if (fn) fns.set(toks[i + 1].text, fn);
    }
  }
  return fns;
}

/** Whether the parenthesis at ``open`` holds parameters: an arrow's, a
 *  function's, a method's or a `catch`'s. */
function isParamList(code: Code, open: number): boolean {
  const { toks, match } = code;
  const close = match[open];
  if (!isPunct(toks[open], "(") || close < open) return false;
  if (isPunct(toks[close + 1], "=>")) return true;
  const prev = toks[open - 1];
  if (isWord(prev, "catch") || isWord(prev, "function") || isWord(toks[open - 2], "function")) return true;
  return prev?.kind === "id" && !STATEMENT_HEADS.has(prev.text) && isPunct(toks[close + 1], "{");
}

/** Whether the token at ``i`` sits in parameters or in a destructuring
 *  `const { … } =` / `for (const [ … ] of …)`. */
function inBinding(code: Code, i: number): boolean {
  for (let o = code.parent[i]; o >= 0; o = code.parent[o]) {
    if (isParamList(code, o)) return true;
    if ((isPunct(code.toks[o], "{") || isPunct(code.toks[o], "[")) && declares(code.toks[o - 1])) return true;
  }
  return false;
}

/** How many times ``name`` is bound in ``code``: declared, taken as a
 *  parameter, destructured or assigned. Bound more than where the caller is
 *  put in it, it may hold something else there, so it is not read. */
function bindings(code: Code, name: string): number {
  const { toks } = code;
  let count = 0;
  for (let i = 0; i < toks.length; i++) {
    if (!isWord(toks[i], name)) continue;
    const [prev, next] = [toks[i - 1], toks[i + 1]];
    if (isMember(prev)) continue; // a property
    if (isPunct(next, ":") && (isPunct(prev, "{") || isPunct(prev, ","))) continue; // a key
    const named = prev?.kind === "id" && (DECLARES.has(prev.text) || prev.text === "function" || prev.text === "class");
    if (named || isPunct(next, "=>") || isPunct(next, "=") || inBinding(code, i)) count += 1;
  }
  return count;
}

/** Whether the parenthesis at ``open`` groups an expression (rather than
 *  holding a call's arguments). */
function groups(code: Code, open: number): boolean {
  return startsExpression(code.toks[open - 1]);
}

/** Where the value from ``start`` to ``end`` goes: out through `await` and
 *  grouping parentheses, then down the member chain it is called on. */
function reach(code: Code, start: number, end: number): { start: number; end: number; chain: string[] } {
  const { toks, match } = code;
  let [s, e] = [start, end];
  for (;;) {
    const chain: string[] = [];
    let j = e + 1;
    while (isMember(toks[j]) && toks[j + 1]?.kind === "id") {
      chain.push(toks[j + 1].text);
      j += 2;
    }
    if (chain.length > 0) return { start: s, end: j - 1, chain };
    if (isWord(toks[s - 1], "await")) {
      s -= 1;
    } else if (isPunct(toks[s - 1], "(") && match[s - 1] === e + 1 && groups(code, s - 1)) {
      s -= 1;
      e += 1;
    } else {
      return { start: s, end: e, chain };
    }
  }
}

/** A call at ``i`` that makes the caller: `callerFor(`, `ns.callerFor(`,
 *  `(0, ns.callerFor)(`, or `wrapper(` for a function that hands it out. */
function callerMadeAt(code: Code, i: number, wrappers: ReadonlySet<string>): { start: number; open: number } | null {
  const { toks, match } = code;
  const tok = toks[i];
  if (tok?.kind !== "id" || isWord(toks[i - 1], "function")) return null;
  const direct = tok.text === "callerFor";
  if (!direct && !(wrappers.has(tok.text) && !isMember(toks[i - 1]))) return null;
  if (isPunct(toks[i + 1], "(") && match[i + 1] > i) {
    let start = i;
    while (direct && isPunct(toks[start - 1], ".") && toks[start - 2]?.kind === "id") start -= 2;
    return declares(toks[start - 1]) ? null : { start, open: i + 1 };
  }
  const opener = match[i + 1];
  const transformed = direct && isPunct(toks[i + 1], ")") && isPunct(toks[i + 2], "(") && opener >= 0;
  return transformed && isPunct(toks[opener + 2], ",") && match[i + 2] > i ? { start: opener, open: i + 2 } : null;
}

/** The caller made by exactly the tokens from ``from`` to ``to`` (end excluded). */
function callerMadeIn(code: Code, from: number, to: number, wrappers: ReadonlySet<string>): boolean {
  for (let i = from; i < to; i++) {
    const made = callerMadeAt(code, i, wrappers);
    if (made) return made.start === from && code.match[made.open] === to - 1;
  }
  return false;
}

/** `{ key, key: name, key = fallback }` of a destructuring, as [key, name]. */
function patternNames(code: Code, open: number): [string, string][] {
  return items(code, open).flatMap(([from, to]): [string, string][] => {
    const [key, sep, name] = [code.toks[from], code.toks[from + 1], code.toks[from + 2]];
    if (key?.kind !== "id") return [];
    if (from + 1 === to || isPunct(sep, "=")) return [[key.text, key.text]];
    return isPunct(sep, ":") && name?.kind === "id" && from + 3 === to ? [[key.text, name.text]] : [];
  });
}

/** Whether the brace at ``open`` starts a function's body (an arrow's, or
 *  after a function's or a method's parameters). */
function opensFunctionBody(code: Code, open: number): boolean {
  const before = code.toks[open - 1];
  if (isPunct(before, "=>")) return true;
  return isPunct(before, ")") && isParamList(code, code.match[open - 1]);
}

/** Whether the value from ``start`` to ``end`` is what the function being
 *  read returns, as it is: `return <it>;` in its own body, never one nested
 *  in it, and never part of a larger expression (`return it && rows`). An
 *  arrow's expression body reads as `return …` (functionAt). */
function returnedAsIs(code: Code, start: number, end: number): boolean {
  const { toks } = code;
  if (!isWord(toks[start - 1], "return")) return false;
  const after = toks[end + 1];
  if (after !== undefined && !isPunct(after, ";") && !isPunct(after, "}")) return false;
  for (let o = code.parent[start - 1]; o >= 0; o = code.parent[o]) {
    if (isPunct(toks[o], "{") && opensFunctionBody(code, o)) return false;
  }
  return true;
}

interface Reading {
  /** The procedure paths called on the caller, by the token that leads to each. */
  calls: { at: number; path: string }[];
  /** The code returns the caller itself: a function of it hands it out. */
  handsOut: boolean;
}

/** What ``body`` calls on the caller. ``handed`` are its parameters given the
 *  caller (or part of it: the path already walked); functions of ``scope``
 *  it calls are read too, ``seen`` once each, at most MAX_HELPER_DEPTH deep. */
function read(
  body: Tok[],
  handed: ReadonlyMap<string, string[]>,
  scope: SetScope,
  seen: Set<string>,
  depth: number,
): Reading {
  const code = codeOf(body);
  const { toks, match } = code;
  const calls: Reading["calls"] = [];
  const names = new Map<string, string[]>();
  let handsOut = false;
  for (const [name, prefix] of handed) {
    if (bindings(code, name) === 0) names.set(name, prefix);
  }
  const bind = (name: string, path: string[]) => {
    if (bindings(code, name) === 1) names.set(name, path);
  };
  // A name the body binds itself is its own, never the set files' function.
  const local = new Map<string, boolean>();
  const isLocal = (name: string) => {
    const known = local.get(name);
    if (known !== undefined) return known;
    const bound = bindings(code, name) > 0;
    local.set(name, bound);
    return bound;
  };
  const wrappers = new Set([...scope.wrappers].filter((name) => !isLocal(name)));
  const called = (at: number, path: string[]) => {
    if (path.length > 0 && !PROMISE_METHODS.has(path[0])) calls.push({ at, path: path.join(".") });
  };

  // Where the caller is made: kept under a name, called on, or returned.
  for (let i = 0; i < toks.length; i++) {
    const made = callerMadeAt(code, i, wrappers);
    if (!made) continue;
    const { start, end, chain } = reach(code, made.start, match[made.open]);
    const [before, target] = [toks[start - 1], toks[start - 2]];
    if (isPunct(toks[end + 1], "(")) {
      called(i, chain);
    } else if (isPunct(before, "=") && target?.kind === "id" && declares(toks[start - 3])) {
      bind(target.text, chain);
    } else if (isPunct(before, "=") && isPunct(target, "}") && declares(toks[match[start - 2] - 1])) {
      for (const [key, name] of patternNames(code, match[start - 2])) bind(name, [...chain, key]);
    } else if (chain.length === 0 && returnedAsIs(code, start, end)) {
      handsOut = true;
    }
  }

  // The names it is kept under.
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    const prefix = tok.kind === "id" ? names.get(tok.text) : undefined;
    if (!prefix || isMember(toks[i - 1])) continue;
    const { start, end, chain } = reach(code, i, i);
    if (chain.length > 0 && isPunct(toks[end + 1], "(")) called(i, [...prefix, ...chain]);
    else if (chain.length === 0 && prefix.length === 0 && returnedAsIs(code, start, end)) handsOut = true;
  }

  // The set's functions it calls, with the caller handed to them or not.
  for (let i = 0; depth < MAX_HELPER_DEPTH && i < toks.length; i++) {
    const tok = toks[i];
    const named = tok.kind === "id" && !scope.wrappers.has(tok.text) && !isLocal(tok.text);
    const fn = named ? scope.fns.get(tok.text) : undefined;
    if (!fn || isMember(toks[i - 1]) || !isPunct(toks[i + 1], "(") || match[i + 1] < i) continue;
    const given = new Map<string, string[]>();
    items(code, i + 1).forEach(([from, to], k) => {
      const param = fn.params[k];
      let s = from;
      while (s < to && isWord(toks[s], "await")) s += 1;
      const prefix = toks[s]?.kind === "id" && s === to - 1 ? names.get(toks[s].text) : undefined;
      if (param && prefix) given.set(param, prefix);
      else if (param && callerMadeIn(code, s, to, wrappers)) given.set(param, []);
    });
    const key = `${tok.text}(${[...given].map(([param, path]) => `${param}=${path.join(".")}`).join(",")})`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const { path } of read(fn.body, given, scope, seen, depth + 1).calls) calls.push({ at: i, path });
  }
  return { calls: calls.sort((a, b) => a.at - b.at), handsOut };
}

/** The functions of ``fns`` that hand out the caller, one through another included. */
function wrappersOf(fns: ReadonlyMap<string, SetFn>): Set<string> {
  const wrappers = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, fn] of fns) {
      if (wrappers.has(name)) continue;
      if (read(fn.body, new Map(), { fns, wrappers }, new Set(), MAX_HELPER_DEPTH).handsOut) {
        wrappers.add(name);
        grew = true;
      }
    }
  }
  return wrappers;
}

/** A module path without its extension, for matching an import to a file. */
function modulePath(path: string): string {
  return normalize(path).replace(MODULE_EXTENSION, "");
}

/** The set files' functions ``code`` (the file at ``file``) imports by name,
 *  as [local name, exported name, module path]. */
function folderImports(file: string, code: string): [string, string, string][] {
  const out: [string, string, string][] = [];
  for (const [, names, spec] of code.matchAll(FOLDER_IMPORT)) {
    const from = modulePath(join(dirname(file), spec));
    for (const part of names.split(",")) {
      const found = IMPORT_NAME.exec(part);
      if (found) out.push([found[2] ?? found[1], found[1], from]);
    }
  }
  return out;
}

/** Each set's scope: the functions of the one file that names the set, and
 *  those it imports from the set's other files. A set no single file names
 *  gets none: a function of the same name elsewhere may be another one. */
export function setScopes(files: readonly SetFile[]): SetScopes {
  const parsed = files.map(({ file, code }) => ({ file, code, fns: topLevelFns(codeOf(lex(code))) }));
  const byModule = new Map(parsed.map((entry) => [modulePath(entry.file), entry]));
  const cache = new Map<string, SetScope>();
  return (set) => {
    const cached = cache.get(set);
    if (cached) return cached;
    const quoted = [`"${set}"`, `'${set}'`, `\`${set}\``];
    const own = parsed.filter(({ code }) => quoted.some((text) => code.includes(text)));
    const fns = new Map<string, SetFn>();
    if (own.length === 1) {
      const [{ file, code, fns: its }] = own;
      for (const [name, fn] of its) fns.set(name, fn);
      for (const [name, exported, from] of folderImports(file, code)) {
        const fn = byModule.get(from)?.fns.get(exported);
        if (fn && !fns.has(name)) fns.set(name, fn);
      }
    }
    const scope = { fns, wrappers: wrappersOf(fns) };
    cache.set(set, scope);
    return scope;
  };
}

/** The site's procedures ``source`` (a procedure's code) calls on the caller
 *  that ``known`` (the app's procedure paths) does not have, in the order
 *  first called; the functions of ``scope`` it calls are read with it. */
export function missingCalls(source: string, known: ReadonlySet<string>, scope: SetScope = NO_SCOPE): string[] {
  const paths: string[] = [];
  for (const { path } of read(lex(source), new Map(), scope, new Set(), 0).calls) {
    if (!paths.includes(path)) paths.push(path);
  }
  return paths.filter((path) => !known.has(path)).slice(0, MAX_MISSING_CALLS);
}

// What a caller sends, not what the procedure ends up with (`io: "input"`), and
// a part JSON Schema cannot say (a bigint) left open instead of losing the
// whole schema. A Date is sent as ISO 8601 text, so it says so: left open, an
// assistant can only guess how to write one. tRPC merges chained `.input()`
// objects, so their properties are listed together.
function oneSchema(input: unknown): Record<string, unknown> | null {
  try {
    return z.toJSONSchema(input as z.ZodType, {
      io: "input",
      unrepresentable: "any",
      override: (ctx) => {
        if (ctx.zodSchema._zod.def.type === "date") {
          ctx.jsonSchema.type = "string";
          ctx.jsonSchema.format = "date-time";
        }
      },
    }) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function inputSchema(inputs: unknown[] | undefined): unknown {
  if (!inputs?.length) return { type: "object", properties: {} };
  const schemas = inputs.map(oneSchema);
  if (schemas.length === 1) return schemas[0] ?? { type: "object" };
  if (schemas.some((schema) => !schema || schema.type !== "object")) return { type: "object" };
  const objects = schemas as Record<string, unknown>[];
  return {
    type: "object",
    properties: Object.assign({}, ...objects.map((schema) => schema.properties ?? {})),
    required: [...new Set(objects.flatMap((schema) => (schema.required as string[] | undefined) ?? []))],
  };
}

/** missingCalls for a set's procedure, read across its files and, should that
 *  reading fail, from its own code alone; failing too, it reports nothing. A
 *  read that cannot finish must not cost the site its whole catalog. */
function checkedCalls(
  source: string,
  known: ReadonlySet<string>,
  scopes: SetScopes | undefined,
  set: string,
): string[] {
  try {
    return missingCalls(source, known, scopes?.(set));
  } catch {
    // Read below without the set's files.
  }
  try {
    return missingCalls(source, known);
  } catch {
    return [];
  }
}

/** ``scopes``: the set's files as read for how its procedures reach the
 *  caller (readSetScopes); without them only a procedure's own code is read. */
export function buildCatalog(
  appRouter: { _def: { procedures: Record<string, unknown> } },
  scopes?: SetScopes,
): CatalogRow[] {
  const rows: CatalogRow[] = [];
  const known = new Set(Object.keys(appRouter._def.procedures));
  for (const [path, proc] of Object.entries(appRouter._def.procedures)) {
    if (path.startsWith("auth.")) continue;
    const def = (proc as { _def: ProcedureDef })._def;
    if (def.type !== "query" && def.type !== "mutation") continue;
    const access = def.meta?.access ?? "public";
    if (access === "protected") continue;
    const source = typeof def.resolver === "function" ? def.resolver.toString() : "";
    const schema = inputSchema(def.inputs);
    const attrs: CatalogRow["attrs"] = {};
    const set = setOf(def.meta?.mcp);
    const acts = def.type === "query" && ACTS.test(source);
    if (def.type === "query" && (def.meta?.writes === true || looksLikeWrite(source) || (acts && !set))) {
      attrs.suspect_write = true;
    }
    if (set) attrs.mcp = set;
    if (set && acts) attrs.acts_on_read = true;
    if (set) {
      const missing = checkedCalls(source, known, scopes, set.set);
      if (missing.length > 0) attrs.missing_calls = missing;
    }
    rows.push({
      tool_id: path,
      kind: def.type,
      access,
      description: def.meta?.description?.trim() || null,
      code_hash: createHash("sha256").update(`${path}\n${source}\n${JSON.stringify(schema)}`).digest("hex"),
      input_schema: schema,
      attrs,
    });
  }
  return rows.sort((a, b) => a.tool_id.localeCompare(b.tool_id));
}

/** server/mcp's code files, tests left out: the files mcp-folder.ts walks
 *  (its files()). Kept here rather than imported: that walk is private to a
 *  platform file of its own, and an app may keep an older mcp-folder.ts while
 *  this file is replaced, so an import of something new from it could fail
 *  the whole export. An entry that cannot be read is left out. */
function setSources(folder: string): string[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const path = join(folder, name);
    try {
      if (statSync(path).isDirectory()) return setSources(path);
    } catch {
      return [];
    }
    return SET_SOURCE.test(name) && !SET_TEST.test(name) ? [path] : [];
  });
}

/** The set files as JavaScript, for setScopes. esbuild (the app's own build
 *  tool) strips the types, so a parameter list reads as names; an app without
 *  it, or a file it cannot read, leaves the reading to each procedure's code. */
async function readSetScopes(): Promise<SetScopes | undefined> {
  let esbuild: typeof import("esbuild");
  try {
    esbuild = await import("esbuild");
  } catch {
    return undefined;
  }
  const files: SetFile[] = [];
  for (const path of setSources(MCP_FOLDER)) {
    try {
      const loader = path.endsWith(".tsx") ? "tsx" : "ts";
      files.push({ file: path, code: esbuild.transformSync(readFileSync(path, "utf8"), { loader }).code });
    } catch {
      // Its functions are not followed; what calls them is read as before.
    }
  }
  try {
    return setScopes(files);
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const trpc = await import("./trpc");
  if (!(trpc as { MCP_OPERATOR_READY?: boolean }).MCP_OPERATOR_READY) {
    console.log(`@@MCP_CATALOG@@${JSON.stringify({ ready: false, tools: [] })}`);
    return;
  }
  const { appRouter } = await import("./app-router");
  const { mcpSets } = await import("../mcp/index");
  // A set in server/mcp that reaches past what an MCP may use cannot be opened.
  const catalog = buildCatalog(appRouter as never, await readSetScopes());
  const tools = markFolderBreaches(catalog, Object.keys(mcpSets._def.record), folderBreaches());
  console.log(`@@MCP_CATALOG@@${JSON.stringify({ ready: true, tools })}`);
  process.exit(0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
