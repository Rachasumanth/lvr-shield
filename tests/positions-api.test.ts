import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { positionsResponse } from "../src/lib/positionsApi";
import { LIMIT_PER_MINUTE, resetRateLimitForTests } from "../src/lib/ratelimit";
import type { PositionsResponse } from "../src/lib/positions";

const OWNER = "3st6tZR4gsThWhfvJ15CMVbJ86Su96FzjNMpzzYCmvEv";
const empty = (owner: string): PositionsResponse => ({ owner, fetchedAt: "t", cap: 25, total: 0, shown: 0, truncated: false, truncationNote: null, positions: [], notes: [], source: "test" });
const req = (ip = "203.0.113.5") => ({ headers: new Headers({ "x-forwarded-for": ip }) });

beforeEach(() => resetRateLimitForTests());

describe("owner validation", () => {
  it.each([[null], [undefined], [""], ["abc"], ["0OIl" + "1".repeat(30)], ["1".repeat(45)], [12345], [{ a: 1 }]])("rejects %j with 400 and never calls the loader", async (v) => {
    const load = vi.fn(async (o: string) => empty(o));
    const r = await positionsResponse(req(), v, load);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toMatch(/owner/);
    expect(load).not.toHaveBeenCalled();
  });
  it("rejects a base58-looking string that is not a 32-byte address", async () => {
    const r = await positionsResponse(req(), "z".repeat(44), async (o) => empty(o));
    expect(r.status).toBe(400);
  });
  it("accepts a real address and caches for 30 s at the HTTP layer", async () => {
    const r = await positionsResponse(req(), OWNER, async (o) => empty(o));
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("s-maxage=30");
    expect(((await r.json()) as PositionsResponse).owner).toBe(OWNER);
  });
});

describe("rate limit wiring (shared 20/min/IP counter)", () => {
  it(`allows ${LIMIT_PER_MINUTE} requests per minute per IP, then answers 429 with retry-after, before touching the loader`, async () => {
    const load = vi.fn(async (o: string) => empty(o));
    for (let i = 0; i < LIMIT_PER_MINUTE; i++) expect((await positionsResponse(req("198.51.100.1"), OWNER, load)).status).toBe(200);
    const r = await positionsResponse(req("198.51.100.1"), OWNER, load);
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(load).toHaveBeenCalledTimes(LIMIT_PER_MINUTE);
    expect((await positionsResponse(req("198.51.100.2"), OWNER, load)).status).toBe(200); // another client is unaffected
  });
  it("the route files use the shared limiter and the shared handler", () => {
    const route = readFileSync(new URL("../src/app/api/positions/route.ts", import.meta.url), "utf8");
    expect(route).toContain("positionsResponse");
    const sol = readFileSync(new URL("../src/app/api/positions/sol/route.ts", import.meta.url), "utf8");
    expect(sol).toContain("rateLimited(req)");
    const api = readFileSync(new URL("../src/lib/positionsApi.ts", import.meta.url), "utf8");
    expect(api.indexOf("rateLimited(req)")).toBeLessThan(api.indexOf("validAddress(ownerRaw"));
  });
});

describe("secrets never reach the client", () => {
  const RPC = "https://mainnet.fake-rpc.example/v1/abc123SECRET";
  const old = { ...process.env };
  beforeEach(() => {
    process.env.SOLANA_RPC_URL = RPC;
    process.env.COINGECKO_API_KEY = "CG-testkey1234567890";
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    Object.assign(process.env, old);
    vi.restoreAllMocks();
  });
  it("scrubs the RPC URL, api-key params and CoinGecko keys from a failing loader's message (500)", async () => {
    const boom = async () => {
      throw new Error(`fetch failed for ${RPC}?api-key=ZZZ999 and https://x.helius-rpc.com/?api-key=QQQ111 using CG-testkey1234567890`);
    };
    const r = await positionsResponse(req(), OWNER, boom);
    expect(r.status).toBe(500);
    const text = JSON.stringify(await r.json());
    for (const s of ["abc123SECRET", "ZZZ999", "QQQ111", "testkey1234567890", "fake-rpc.example"]) expect(text).not.toContain(s);
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    for (const s of ["abc123SECRET", "ZZZ999", "QQQ111", "testkey1234567890"]) expect(logged).not.toContain(s);
  });
});
