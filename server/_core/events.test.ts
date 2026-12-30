import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EVENT_ATTEMPTS, emitEvent, reportEvent, signEvent } from "./events";

// The platform's own signer (backend core.agent_network.signing.sign) gave this
// signature for this secret, id, timestamp and body: both ends must agree byte for byte.
const SECRET = "whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const BODY = '{"type":"visitor.signed_up","data":{"user_id":"1"}}';

describe("signEvent", () => {
  it("matches the platform's Standard Webhooks signature", () => {
    expect(signEvent(SECRET, "evt_1", "1700000000", BODY)).toBe("v1,V2YIdg93rIt1LmaV7lmXoogF7zqEFFJwIev4sRbATmU=");
  });

  it("refuses a key that is not a whsec_ key", () => {
    expect(() => signEvent("plain", "evt_1", "1", BODY)).toThrow(/whsec_/);
  });
});

describe("emitEvent", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.PLATFORM_EVENTS_URL = "https://platform.test/swarm/api/v1/sites/p1/events";
    process.env.EVENT_SIGNING_SECRET = SECRET;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  const ok = () => new Response("{}", { status: 202 });

  it("posts the event signed, and reports success", async () => {
    const fetchImpl = vi.fn(async () => ok());
    expect(await emitEvent("visitor.signed_up", { user_id: "1" }, { id: "evt_9", fetchImpl })).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(process.env.PLATFORM_EVENTS_URL);
    const headers = init.headers as Record<string, string>;
    expect(headers["webhook-id"]).toBe("evt_9");
    expect(init.body).toBe('{"type":"visitor.signed_up","data":{"user_id":"1"}}');
    expect(headers["webhook-signature"]).toBe(signEvent(SECRET, "evt_9", headers["webhook-timestamp"], init.body as string));
  });

  it("reports a visitor's first chat message under the conversation's id", async () => {
    const fetchImpl = vi.fn(async () => ok());
    const data = { visitor: { id: "v1" }, message: "Hi" };
    expect(await emitEvent("visitor.message_received", data, { id: "conv_c1", fetchImpl })).toBe(true);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)["webhook-id"]).toBe("conv_c1");
    expect(init.body).toBe('{"type":"visitor.message_received","data":{"visitor":{"id":"v1"},"message":"Hi"}}');
  });

  it("does nothing in a dev preview, where neither variable is set", async () => {
    delete process.env.PLATFORM_EVENTS_URL;
    const fetchImpl = vi.fn(async () => ok());
    expect(await emitEvent("app.order_created", {}, { fetchImpl })).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not report a type the platform would refuse", async () => {
    const fetchImpl = vi.fn(async () => ok());
    for (const type of ["site.published", "app.Order", "app.", "signup", "visitor.message", "visitor.left"]) {
      expect(await emitEvent(type, {}, { fetchImpl })).toBe(false);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("retries a server error once with the same id, and never a refusal", async () => {
    const flaky = vi.fn().mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(ok());
    expect(await emitEvent("app.lead", {}, { id: "evt_r", fetchImpl: flaky })).toBe(true);
    expect(flaky).toHaveBeenCalledTimes(EVENT_ATTEMPTS);
    const ids = flaky.mock.calls.map((c) => ((c[1] as RequestInit).headers as Record<string, string>)["webhook-id"]);
    expect(ids).toEqual(["evt_r", "evt_r"]);

    const refused = vi.fn(async () => new Response("", { status: 422 }));
    expect(await emitEvent("app.lead", {}, { fetchImpl: refused })).toBe(false);
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it("never throws, whatever the network does", async () => {
    const broken = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(await emitEvent("app.lead", {}, { fetchImpl: broken })).toBe(false);
    expect(() => reportEvent("app.lead", {}, { fetchImpl: broken })).not.toThrow();
  });

  it("never throws on data JSON cannot hold, and sends a bigint as its digits", async () => {
    const accept = vi.fn(async () => ok());
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(await emitEvent("app.lead", cycle, { fetchImpl: accept })).toBe(false);
    expect(accept).not.toHaveBeenCalled();

    expect(await emitEvent("app.order_created", { id: 12345678901234567890n }, { fetchImpl: accept })).toBe(true);
    const [, init] = accept.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.body).toBe('{"type":"app.order_created","data":{"id":"12345678901234567890"}}');
  });
});
