import { afterEach, describe, expect, it, vi } from "vitest";
import { initTRPC } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { createTRPCClient } from "@trpc/client";
import superjson from "superjson";
import { z } from "zod";
import { TRPC_MAX_BATCH_SIZE } from "@shared/constants";
import { UNREACHABLE_MESSAGE, isStreamed, makeTrpcClient, trpcLinks } from "./trpc";

const t = initTRPC.create({ transformer: superjson });
const router = t.router({
  double: t.procedure.input(z.number()).mutation(({ input }) => input * 2),
  replyStream: t.procedure.input(z.string()).mutation(async function* ({ input }) {
    for (const piece of input.split(" ")) yield piece;
  }),
});

afterEach(() => vi.unstubAllGlobals());

describe("the tRPC client", () => {
  it("streams the procedures named …Stream and batches the rest", async () => {
    const accepts: string[] = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      accepts.push(new Headers(init.headers).get("trpc-accept") ?? "whole");
      return fetchRequestHandler({
        endpoint: "/trpc",
        req: new Request(new URL(url, "http://app.test"), init),
        router,
        createContext: () => ({}),
      });
    });
    const client = createTRPCClient<typeof router>({ links: trpcLinks() });
    expect(await client.double.mutate(21)).toBe(42);
    const pieces: string[] = [];
    for await (const piece of await client.replyStream.mutate("as it is written")) pieces.push(piece);
    expect(pieces).toEqual(["as", "it", "is", "written"]);
    expect(accepts).toEqual(["whole", "application/jsonl"]);
  });

  it("shows a message, not a JSON parse error, when a CDN page answers instead of the API", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response("<html><body>502 Bad gateway</body></html>", { status: 502, headers: { "content-type": "text/html" } }));
    const client = createTRPCClient<typeof router>({ links: trpcLinks() });
    await expect(client.double.mutate(21)).rejects.toThrow(UNREACHABLE_MESSAGE);
    await expect(client.replyStream.mutate("a b")).rejects.toThrow(UNREACHABLE_MESSAGE);
  });

  it("knows a streamed procedure by its name", () => {
    expect(isStreamed("chat.replyStream")).toBe(true);
    expect(isStreamed("auth.login")).toBe(false);
  });
});

// The server rejects a batch over TRPC_MAX_BATCH_SIZE (2026-12 audit). The
// client's httpBatchLink defaults to an UNLIMITED batch, so without maxItems a
// page firing more queries than that at once would get all of them rejected.
describe("makeTrpcClient batching", () => {
  it("splits simultaneous calls into batches no larger than the server accepts", async () => {
    const sizes: number[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      expect(url).toContain("auth.me");
      const paths = decodeURIComponent(new URL(url, "http://app.test").pathname.replace(/^\/trpc\//, "")).split(",");
      sizes.push(paths.length);
      const body = paths.map(() => ({ result: { data: { json: null } } }));
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    });
    const client = makeTrpcClient();

    await Promise.all(Array.from({ length: 25 }, () => client.auth.me.query()));

    expect(sizes.reduce((a, b) => a + b, 0)).toBe(25);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(TRPC_MAX_BATCH_SIZE);
    vi.unstubAllGlobals();
  });

  // The server refuses non-JSON POSTs on /trpc (logout CSRF, 2026-12 audit).
  // That is only safe if the client's own mutations, input-less ones included,
  // are always sent as JSON.
  it("sends mutations, even input-less ones, as application/json", async () => {
    const types: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      types.push(new Headers(init.headers).get("content-type") ?? "");
      return new Response(JSON.stringify([{ result: { data: { json: null } } }]), {
        headers: { "content-type": "application/json" },
      });
    });
    const client = makeTrpcClient();

    await client.auth.logout.mutate();

    expect(types).toEqual(["application/json"]);
    vi.unstubAllGlobals();
  });
});
