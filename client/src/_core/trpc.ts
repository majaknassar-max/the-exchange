import { createTRPCReact } from "@trpc/react-query";
import { httpBatchLink, httpBatchStreamLink, splitLink } from "@trpc/client";
import superjson from "superjson";
import { TRPC_MAX_BATCH_SIZE } from "@shared/constants";
import type { AppRouter } from "../../../server/routers";

// Typed tRPC client. `AppRouter` is a TYPE-ONLY import from the server, so the
// whole API is end-to-end typed without shipping server code to the browser.
export const trpc = createTRPCReact<AppRouter>();

/** What the page shows when something in front of the site (the CDN's error
 *  page, a proxy timeout) answers instead of the site's API. */
export const UNREACHABLE_MESSAGE = "The server could not be reached. Please try again.";

/** fetch for the links: an answer that is not JSON never came from the API, so
 *  it fails with UNREACHABLE_MESSAGE, never a JSON parse error on the page. */
export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const res = await fetch(input, init);
  if (/json/i.test(res.headers.get("content-type") ?? "")) return res;
  throw new Error(UNREACHABLE_MESSAGE);
}

/** A procedure whose name ends in "Stream" sends its answer as it is made
 *  (an async generator on the server, e.g. an AI reply as it is written).
 *  Every other one is answered whole, so it can still set a cookie. */
export function isStreamed(path: string): boolean {
  return path.endsWith("Stream");
}

/** maxItems must not exceed the server's maxBatchSize, or a page that fires more
 *  queries at once than that would get every one of them rejected. */
export function trpcLinks() {
  return [
    splitLink({
      condition: (op) => isStreamed(op.path),
      true: httpBatchStreamLink({ url: "/trpc", transformer: superjson, fetch: apiFetch, maxItems: TRPC_MAX_BATCH_SIZE }),
      false: httpBatchLink({ url: "/trpc", transformer: superjson, fetch: apiFetch, maxItems: TRPC_MAX_BATCH_SIZE }),
    }),
  ];
}

export function makeTrpcClient() {
  return trpc.createClient({ links: trpcLinks() });
}
