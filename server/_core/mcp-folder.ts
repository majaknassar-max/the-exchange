// What a file in server/mcp (the site's MCP sets) may reach: the folder's own
// files, the tRPC builders (./trpc), callerFor (./mcp-set: the site's existing
// procedures) and zod; types from anywhere. Anything more (the database, a
// service, a library, fetch) would let a set do what the site itself does not,
// which a request from the MCP page is not for. Only TypeScript is read
// (.ts, .tsx, .mts, .cts), so a JavaScript, native or wasm file in the folder
// is a breach of its own. The folder's tests are not read either (they may use
// the test helpers), so a set's file may not import one. The catalog export reads this
// (attrs.outside_folder), so a set past it cannot be opened, and
// mcp-folder.test.ts fails the site's own tests before that.
// Platform file: the agent does not edit _core.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const MCP_FOLDER = fileURLToPath(new URL("../mcp", import.meta.url));
const CORE = dirname(fileURLToPath(import.meta.url));
const SERVER = dirname(CORE);
const MODULES = new Set(["zod"]);
const CORE_FILES = new Set(["trpc", "mcp-set"].map((name) => join(CORE, name)));

const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;
const LINE_COMMENT = /(^|[^:"'`])\/\/.*$/gm;
const STATIC =
  /\b(import|export)\s+(type\s+)?([^;"'`]*?)\bfrom\s*["']([^"']+)["']/g;
const BARE = /\bimport\s*["']([^"']+)["']/g;
const CALLED = /\b(import|require)\s*\(([^)]*)\)/g;
const LITERAL = /^\s*["']([^"']+)["']\s*$/;
const STRING = /(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g;
// A comma between every two names, and each run of spaces matched in one place:
// were either left open, a list that does not match would be tried in every
// way it can be split, twice as many for each name.
const TYPE_NAMES =
  /^\s*\{\s*type\s+[\w$]+(?:\s+as\s+[\w$]+)?(?:\s*,\s*type\s+[\w$]+(?:\s+as\s+[\w$]+)?)*(?:\s*,)?\s*\}\s*$/;
const REACHES: [RegExp, string][] = [
  [/\bdb\b/, "db"],
  [/\bfetch\s*\(/, "fetch"],
  // The ways round a name this reads for: globalThis["fe" + "tch"] (or Node's
  // global), code built from a string, eval passed on as (0, eval)(…). A set
  // has no use for any. Not a property of the same name: re.global, x.eval.
  [/\bglobalThis\b/, "globalThis"],
  [/(?<![.\w$])global\s*(\?\.|[[.])/, "global"],
  [/(?<![.\w$])eval\b/, "eval"],
  [/\bnew\s+Function\b|\bFunction\s*\(/, "Function"],
];
// Code this cannot read: only TypeScript is checked, so a .js file of the
// folder (which a set's file imports as "./x", or "./x.js"), or a native
// addon or wasm module, would reach for anything unseen. Any is itself a breach.
const UNCHECKED = /\.(js|jsx|mjs|cjs|node|wasm)$/;
const BINARY = /\.(node|wasm)$/;
const TEST = /\.test\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
// An import of one of the folder's tests, with or without its extension: left
// unread above, a test could hand a set's file whatever it imports itself.
const TEST_TARGET = /\.test(\.(ts|tsx|mts|cts|js|jsx|mjs|cjs))?$/i;
// "./x.ts?v=1" loads ./x.ts: the query or hash is not part of the file.
const SUFFIX = /[?#].*$/;

/** One thing a file in server/mcp reaches for that it may not. */
export interface FolderBreach {
  /** The file, relative to server/ (for example "mcp/coupons.ts"). */
  file: string;
  /** What it reaches for: the module it imports, or "db" / "fetch". */
  what: string;
}

/** The folder's files, tests left out, that ``kind`` matches. */
function files(folder: string, kind: RegExp = /\.(ts|tsx|mts|cts)$/): string[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) return files(path, kind);
    return kind.test(name) && !TEST.test(name) ? [path] : [];
  });
}

function allowed(spec: string, file: string, folder: string): boolean {
  if (MODULES.has(spec)) return true;
  if (!spec.startsWith(".")) return false;
  const path = resolve(dirname(file), spec.replace(SUFFIX, ""));
  if (TEST_TARGET.test(path)) return false;
  const target = path.replace(/\.(ts|js|mts|mjs)$/, "");
  const inFolder = target === folder || target.startsWith(folder + sep);
  return inFolder || CORE_FILES.has(target);
}

/** Every thing the files of ``folder`` reach for that an MCP set may not.
 *  Tests are left out: they may use the test helpers. */
export function folderBreaches(folder: string = MCP_FOLDER): FolderBreach[] {
  const root = resolve(folder);
  const out: FolderBreach[] = [];
  for (const path of files(root)) {
    const code = readFileSync(path, "utf8")
      .replace(BLOCK_COMMENT, "")
      .replace(LINE_COMMENT, "$1");
    const file = relative(SERVER, path).split(sep).join("/");
    const found = new Set<string>();
    for (const [, , type, names, spec] of code.matchAll(STATIC)) {
      // Erased at build time: `import type …`, or every name imported as a type.
      const typeOnly = Boolean(type) || TYPE_NAMES.test(names);
      if (!typeOnly && !allowed(spec, path, root)) found.add(spec);
    }
    for (const [, spec] of code.matchAll(BARE)) {
      if (!allowed(spec, path, root)) found.add(spec);
    }
    for (const [, how, arg] of code.matchAll(CALLED)) {
      const spec = LITERAL.exec(arg)?.[1];
      if (spec === undefined) found.add(`${how}(…)`);
      else if (!allowed(spec, path, root)) found.add(spec);
    }
    // Names in code, not in strings: "../db" is an import, judged above.
    const names = code.replace(STRING, '""');
    for (const [pattern, what] of REACHES) {
      if (pattern.test(names)) found.add(what);
    }
    for (const what of found) out.push({ file, what });
  }
  for (const path of files(root, UNCHECKED)) {
    const what = BINARY.test(path)
      ? "a native or wasm module (only TypeScript is checked)"
      : "JavaScript (only TypeScript is checked)";
    out.push({ file: relative(SERVER, path).split(sep).join("/"), what });
  }
  return out;
}

/** The catalog's rows with every procedure of a set in server/mcp marked
 *  (attrs.outside_folder) when a file of the folder breaches it: the folder
 *  is one place, and a set's file can import any other file of it. Marked by
 *  where it is served, not by its meta: a procedure of the folder written
 *  without `.meta({ mcp })` would otherwise be opened as a plain site tool. */
export function markFolderBreaches<
  Row extends {
    tool_id: string;
    attrs: { mcp?: unknown; outside_folder?: string };
  },
>(rows: Row[], folderNames: Iterable<string>, breaches: FolderBreach[]): Row[] {
  if (breaches.length === 0) return rows;
  const names = new Set(folderNames);
  const note = breaches
    .slice(0, 3)
    .map(({ file, what }) => `${file}: ${what}`)
    .join("; ");
  for (const row of rows) {
    if (names.has(row.tool_id.split(".")[0] ?? ""))
      row.attrs.outside_folder = note;
  }
  return rows;
}
