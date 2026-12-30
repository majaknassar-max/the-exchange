// The app's whole router: the site's own procedures (../routers) and its MCP
// sets (../mcp), side by side at the top level, so a set moved out of
// routers.ts keeps the paths its tools were published under. A name both
// define stops the app at start-up instead of one silently hiding the other.
// Platform file: the agent does not edit _core.
// "../mcp/index", never "../mcp": a site with a server/mcp.ts of its own would
// have that resolved first, and no mcpSets in it.
import type { AnyRouter } from "@trpc/server";
import { mcpSets } from "../mcp/index";
import { appRouter as siteRouter } from "../routers";
import { router } from "./trpc";

/** What a router was made of, as router() takes it. tRPC keeps a router
 *  registered with lazy() out of _def.record until its first call, in
 *  _def.lazy under its dotted path: left out here, the site's pages would get
 *  "No procedure found" for it. Not t.mergeRouters: it drops them too in the
 *  tRPC older apps have (11.18), and throws for a router of another initTRPC. */
function partsOf<T extends AnyRouter>(from: T): T["_def"]["record"] {
  const parts: Record<string, unknown> = { ...from._def.record };
  for (const [path, { ref }] of Object.entries(from._def.lazy)) {
    const names = path.split(".");
    let at = parts;
    // Down the routers that are there; what is left is the name it was given,
    // dots and all ("reports.history" beside a procedure called reports).
    while (names.length > 1 && typeof at[names[0]] === "object") {
      const name = names.shift() as string;
      at = at[name] = { ...(at[name] as Record<string, unknown>) };
    }
    at[names.join(".")] = ref;
  }
  return parts as T["_def"]["record"];
}

const site = partsOf(siteRouter);
const sets = partsOf(mcpSets);
const clash = Object.keys(sets).filter((name) => name in site);
if (clash.length > 0) {
  throw new Error(
    `server/mcp and routers.ts both define ${clash.join(", ")}: move a set into server/mcp, do not copy it.`,
  );
}

export const appRouter = router({ ...site, ...sets });
