import { afterEach, beforeEach, describe, expect, it } from "vitest";

const savedKey = process.env.COINGECKO_API_KEY;
const pool = (name: string, worst: string, keys: string[]) => ({ name, dataQuality: { worst, flags: keys.map((key) => ({ key })) } });

describe("/api/health data-quality summary", () => {
  beforeEach(async () => {
    (globalThis as unknown as { __lvrState?: unknown }).__lvrState = undefined;
    process.env.COINGECKO_API_KEY = "CG-TESTKEY123";
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.COINGECKO_API_KEY;
    else process.env.COINGECKO_API_KEY = savedKey;
  });

  const withBody = async (pools: unknown[], failures = 0) => {
    const { gstate } = await import("../src/lib/gstate");
    const st = gstate<Record<string, unknown>>("board", () => ({}));
    Object.assign(st, { body: { pools, errors: [] }, builtAt: Date.now(), inflight: null, lastAttemptAt: Date.now(), lastSuccessAt: Date.now(), lastError: null, consecutiveFailures: failures, lastBuildMs: 1, refreshes: 1 });
    const { healthResponse } = await import("../src/lib/health");
    const res = await healthResponse(new Request("http://x/api/health"));
    return { status: res.status, j: (await res.json()) as Record<string, any> };
  };

  it("counts pools with bad and warn flags, lists them, adds a warning, and still answers 200 (data quality never turns health red)", async () => {
    const { status, j } = await withBody([pool("A", "bad", ["stale-candles", "coverage"]), pool("B", "warn", ["coverage"]), pool("C", "ok", []), pool("D", "warn", ["turnover"])]);
    expect(status).toBe(200);
    expect(j.ok).toBe(true);
    expect(j.dataQuality).toMatchObject({ pools: 4, withBad: 1, withWarn: 2, clean: 1 });
    expect(j.dataQuality.byPool[0]).toEqual({ name: "A", worst: "bad", flags: ["stale-candles", "coverage"] });
    expect(j.warnings.join(" ")).toMatch(/1 pool\(s\) have bad data-quality flags: A \(stale-candles, coverage\)/);
  });
  it("is null before the first board build, and the existing 503 rules are unchanged", async () => {
    const { gstate } = await import("../src/lib/gstate");
    const st = gstate<Record<string, unknown>>("board", () => ({ body: null }));
    st.body = null;
    const { healthResponse } = await import("../src/lib/health");
    const j = (await (await healthResponse(new Request("http://x/api/health"))).json()) as Record<string, any>;
    expect(j.dataQuality).toBeNull();
    const red = await withBody([pool("A", "ok", [])], 3);
    expect(red.status).toBe(503);
    expect(red.j.reasons.join(" ")).toMatch(/board refresh failed 3 times/);
    delete process.env.COINGECKO_API_KEY;
    const nokey = await withBody([pool("A", "ok", [])]);
    expect(nokey.status).toBe(503);
  });
});
