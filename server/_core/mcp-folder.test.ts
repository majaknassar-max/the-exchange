import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { folderBreaches, markFolderBreaches, MCP_FOLDER } from "./mcp-folder";

// The site's own MCP folder: a set there may call only what the site already
// does. When this fails, the catalog export keeps the folder's sets closed too.
describe("server/mcp", () => {
  it("reaches only for the folder, the tRPC builders, callerFor and zod", () => {
    expect(folderBreaches(MCP_FOLDER)).toEqual([]);
  });
});

function folder(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "mcp-folder-"));
  for (const [name, code] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, code);
  }
  return root;
}

const what = (root: string) =>
  folderBreaches(root)
    .map((b) => b.what)
    .sort();

describe("folderBreaches", () => {
  it("lets a set use zod, its own folder, and types from anywhere", () => {
    const root = folder({
      "orders.ts": [
        'import { z } from "zod";',
        'import { helper } from "./shared/helper";',
        'import type { AppContext } from "../_core/context";',
        'import { type Order } from "../db";',
        'export * from "./shared/helper";',
        "// a comment naming db and fetch( is not code",
      ].join("\n"),
      "shared/helper.ts":
        'import { z } from "zod";\nexport const helper = z.string();',
      "orders.test.ts":
        'import { makeCaller } from "../_core/test-caller";\nimport { vi } from "vitest";',
    });
    expect(what(root)).toEqual([]);
  });

  it("flags the database, other site code, libraries, fetch and computed imports", () => {
    const root = folder({
      "coupons.ts": [
        'import { db } from "../_core/db";',
        'import { listOrders } from "../db";',
        'import Stripe from "stripe";',
        'import "../services/mailer";',
        'const out = await fetch("https://example.com");',
        "const mod = await import(name);",
        "const ctxDb = ctx.db;",
      ].join("\n"),
    });
    expect(what(root)).toEqual([
      "../_core/db",
      "../db",
      "../services/mailer",
      "db",
      "fetch",
      "import(…)",
      "stripe",
    ]);
    expect(folderBreaches(root)[0]?.file.endsWith("coupons.ts")).toBe(true);
  });

  it("tells an import of types only from one that also brings a value", () => {
    const types = folder({
      "orders.ts": [
        "import {",
        "  type Order,",
        "  type Item as OrderItem,",
        '} from "../db";',
        'import {type A,type $b} from "../services/mailer";',
        'export { type C , type D } from "stripe";',
      ].join("\n"),
    });
    expect(what(types)).toEqual([]);
    const values = folder({
      "orders.ts": [
        'import { type Order, orders as all } from "../db";',
        "import {",
        "  listOrders,",
        "  type Item,",
        '} from "../orders";',
        'import { type as kind } from "../kinds";',
        'import {} from "../empty";',
        'import { type A type B } from "../broken";',
      ].join("\n"),
    });
    expect(what(values)).toEqual(["../broken", "../db", "../empty", "../kinds", "../orders"]);
  });

  it("reads a long import list whose commas are missing in no time", () => {
    const root = folder({
      "orders.ts": `import {${" type $".repeat(28)} ! } from "../db";\nimport {type A${" ".repeat(20_000)}! } from "../b";`,
    });
    const started = performance.now();
    expect(what(root)).toEqual(["../b", "../db"]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("finds nothing in a folder that is not there", () => {
    expect(folderBreaches(join(tmpdir(), "no-such-mcp-folder"))).toEqual([]);
  });

  it("flags a JavaScript file of the folder, which it cannot read", () => {
    // Imported as "./helper" or "./helper.js", it could reach anything unseen.
    const root = folder({
      "orders.ts": 'import { refund } from "./helper.js";',
      "helper.js": 'import Stripe from "stripe";\nexport const refund = () => new Stripe("k");',
      "util.mjs": "export const x = 1;",
      "orders.test.js": "// a test, never served",
    });
    const found = folderBreaches(root).map((b) => [b.file.split("/").pop(), b.what]);
    expect(found.sort((a, b) => a.join(" ").localeCompare(b.join(" ")))).toEqual([
      ["helper.js", "JavaScript (only TypeScript is checked)"],
      ["util.mjs", "JavaScript (only TypeScript is checked)"],
    ]);
  });

  it("flags the ways round a name it reads for", () => {
    const root = folder({
      "orders.ts": [
        'const call = globalThis["fe" + "tch"];',
        'const run = eval("1");',
        'const made = new Function("return 1");',
        "const fine = someFunction(1);",
      ].join("\n"),
    });
    expect(what(root)).toEqual(["Function", "eval", "globalThis"]);
  });

  it("flags Node's global and eval passed on, not properties of the same name", () => {
    const flagged = folder({
      "orders.ts": [
        'const call = global["fe" + "tch"];',
        "const env = global.process;",
        'const run = (0, eval)("1");',
      ].join("\n"),
    });
    expect(what(flagged)).toEqual(["eval", "global"]);
    const fine = folder({
      "orders.ts": [
        "const opts = { global: true };",
        "const g = /x/g.global;",
        "const e = runner.eval;",
        "const evaluated = evaluate(1);",
        "type Flags = { global?: boolean };",
      ].join("\n"),
    });
    expect(what(fine)).toEqual([]);
  });

  it("flags an import of the folder's tests, which it does not read", () => {
    // A test may import anything: a set's file must not borrow it.
    const root = folder({
      "orders.ts": [
        'import { pay } from "./pay.test";',
        'import { refund } from "./pay.test.js";',
        'import { void_ } from "./shared/void.test.ts?raw";',
        'import { ok } from "./testing";',
      ].join("\n"),
      "pay.test.ts": 'import { db } from "../db";\nexport const pay = db;',
      "shared/void.test.ts": "export const void_ = 1;",
      "testing.ts": "export const ok = 1;",
    });
    expect(what(root)).toEqual(["./pay.test", "./pay.test.js", "./shared/void.test.ts?raw"]);
  });

  it("reads .cts files, and flags a native or wasm file", () => {
    const root = folder({
      "orders.cts": 'import Stripe from "stripe";',
      "addon.node": "",
      "calc.wasm": "",
    });
    const found = folderBreaches(root).map((b) => [b.file.split("/").pop(), b.what]);
    expect(found.sort((a, b) => a.join(" ").localeCompare(b.join(" ")))).toEqual([
      ["addon.node", "a native or wasm module (only TypeScript is checked)"],
      ["calc.wasm", "a native or wasm module (only TypeScript is checked)"],
      ["orders.cts", "stripe"],
    ]);
  });
});

describe("markFolderBreaches", () => {
  const rows = () => [
    {
      tool_id: "ordersSet.recent",
      attrs: { mcp: { set: "c-1", name: "订单" } } as {
        mcp?: unknown;
        outside_folder?: string;
      },
    },
    {
      tool_id: "orders.list",
      attrs: {} as { mcp?: unknown; outside_folder?: string },
    },
    {
      // In the folder, written without .meta({ mcp }): still the folder's.
      tool_id: "ordersSet.raw",
      attrs: {} as { mcp?: unknown; outside_folder?: string },
    },
    {
      tool_id: "defaultSet.lowStock",
      attrs: { mcp: { set: "default", name: "商城" } } as {
        mcp?: unknown;
        outside_folder?: string;
      },
    },
  ];

  it("closes every set of the folder, and nothing outside it, when the folder breaches", () => {
    const marked = markFolderBreaches(
      rows(),
      ["ordersSet"],
      [{ file: "mcp/coupons.ts", what: "../db" }],
    );
    expect(marked.map((r) => r.attrs.outside_folder)).toEqual([
      "mcp/coupons.ts: ../db",
      undefined,
      "mcp/coupons.ts: ../db",
      undefined,
    ]);
    expect(
      markFolderBreaches(rows(), ["ordersSet"], []).every(
        (r) => !r.attrs.outside_folder,
      ),
    ).toBe(true);
  });
});
