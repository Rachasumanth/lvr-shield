import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearCache } from "../src/lib/cache";
import { DEFAULT_HORIZON_DAYS, planInputs, type Snapshot } from "../src/lib/board";
import { boardResponse, planResponse, poolResponse } from "../src/lib/modelApi";
import { MC_MAX_PATHS, MC_MIN_PATHS, MC_PATH_STEP_BUDGET, mcPaths, parseDeposit, parseSize, planKey, quantizeHorizon, quantizePrice, quantizeRange, snapKey } from "../src/lib/params";
import { LIMIT_PER_MINUTE, resetRateLimitForTests } from "../src/lib/ratelimit";
import { POOLS } from "../src/lib/pools";
import { yieldModel, stressPlan } from "../src/lib/lvr";

const ADDR = POOLS[0].address;
const req = (ip = "203.0.113.7") => ({ headers: new Headers({ "x-forwarded-for": ip }) });

function fakeSnapshot(): Snapshot {
  const sigma = 0.6;
  const P = 250;
  const L = 40_000;
  const lvrPerL = (sigma * sigma * Math.sqrt(P)) / 4;
  return {
    address: ADDR,
    name: "FAKE/USDC",
    inspection: { P, Lactive_real: L, Lfee_real: L, sigmaAnnualized: sigma, feeRate: 0.0002, protocolFeeRatePct: 13, volumeQuotePerYear: (3 * lvrPerL * L) / (0.0002 * 0.87), quoteUsd: 1 },
    model: { range: { lo: 225, hi: 275, tickLower: 0, tickUpper: 0, pct: 10 }, yield: {} },
    measured: { tvlUsd: 62_000 },
    dataQuality: { worst: "ok", flags: [] },
  } as unknown as Snapshot;
}

beforeEach(() => {
  clearCache();
  resetRateLimitForTests();
});

describe("board ?size= validation", () => {
  it.each(["2000", "0", "-1000", "abc", "", "1000.5", "5000x", "1e9", "NaN"])("size=%j is a 400 and the board is never loaded", async (v) => {
    const load = vi.fn();
    const r = await boardResponse(new URLSearchParams({ size: v }), load as never);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toMatch(/size must be one of 1000, 5000, 10000, 50000/);
    expect(load).not.toHaveBeenCalled();
  });
  it("default is 5000; every allowed size is accepted; all sizes read the same cached body and never rebuild a snapshot", async () => {
    const pool = fakeSnapshot();
    const body = { asOf: "t", poolsVerifiedAt: "2026-12-10T00:00:00Z", pools: [pool], errors: [], rpcCalls: {}, refresh: {} };
    const load = vi.fn(async () => body as never);
    const sizes: Record<string, number> = {};
    for (const q of [new URLSearchParams(), ...[1000, 5000, 10000, 50000].map((s) => new URLSearchParams({ size: String(s) }))]) {
      const r = await boardResponse(q, load);
      expect(r.status).toBe(200);
      const j = (await r.json()) as { size: number; pools: { sized: { depositUsd: number; netApr: number; dilution: number } }[] };
      expect(j.pools[0].sized.depositUsd).toBe(j.size);
      sizes[q.get("size") ?? "default"] = j.pools[0].sized.netApr;
    }
    expect(sizes.default).toBe(sizes["5000"]);
    expect(sizes["1000"]).toBeGreaterThan(sizes["5000"]);
    expect(sizes["5000"]).toBeGreaterThan(sizes["10000"]);
    expect(sizes["10000"]).toBeGreaterThan(sizes["50000"]);
    expect(load).toHaveBeenCalledTimes(5); // one cached-body read per request, no other work
    expect(pool.model.yield).toEqual({}); // the cached snapshot is not mutated
  });
  it("parseSize", () => {
    expect(parseSize(null)).toBe(5000);
    expect(parseSize("10000")).toBe(10000);
    expect(() => parseSize("7")).toThrow();
  });
});

describe("quantization and cache keys", () => {
  it("lo/hi round to 4 significant digits, horizon to whole days", () => {
    expect(quantizePrice(150.2345)).toBe(150.2);
    expect(quantizePrice(0.00123456)).toBe(0.001235);
    expect(quantizePrice(98765.4)).toBe(98770);
    expect(quantizeHorizon("7.4")).toBe(7);
    expect(quantizeHorizon(6.6)).toBe(7);
    expect(quantizeHorizon("30")).toBe(30);
    for (const bad of [0, 0.4, 30.6, 31, 90, NaN, "abc", null, undefined]) expect(() => quantizeHorizon(bad)).toThrow();
  });
  it("nearby values share a cache key; distinct quanta do not", () => {
    const k = (lo: number, hi: number, h: number) => planKey("A", quantizeRange(lo, hi), quantizeHorizon(h));
    expect(k(150.21, 180.04, 6.6)).toBe(k(150.24, 180.01, 7.4));
    expect(k(150.21, 180.04, 7)).not.toBe(k(150.3, 180.04, 7));
    expect(snapKey("A", quantizeRange(150.21, 180.04), 7)).toBe(snapKey("A", quantizeRange(150.2399, 180.0449), 7));
    expect(snapKey("A", undefined, 7)).toBe("snap:A:default:7");
  });
  it("hi must exceed lo after quantization; zero or negative lo is rejected", () => {
    expect(() => quantizeRange(150.21, 150.24)).toThrow(/greater than lo/);
    expect(() => quantizeRange(0, 10)).toThrow();
    expect(() => quantizeRange(-1, 10)).toThrow();
    expect(() => quantizeRange("x", 10)).toThrow();
  });
  it("deposit: 1 .. 10,000,000, optional", () => {
    expect(parseDeposit(undefined)).toBeUndefined();
    expect(parseDeposit(1)).toBe(1);
    expect(parseDeposit("25000")).toBe(25000);
    expect(parseDeposit(1e7)).toBe(1e7);
    for (const bad of [0, 0.99, -5, 10_000_001, NaN, "abc", true, {}]) expect(() => parseDeposit(bad)).toThrow();
  });
  it("Monte Carlo paths: 600 up to a 10-day horizon, fewer beyond, never below 200, work bounded", () => {
    expect(mcPaths(7)).toBe(MC_MAX_PATHS);
    expect(mcPaths(10)).toBe(MC_MAX_PATHS);
    expect(mcPaths(30)).toBeLessThan(MC_MAX_PATHS);
    expect(mcPaths(30)).toBeGreaterThanOrEqual(MC_MIN_PATHS);
    for (let h = 1; h <= 30; h++) expect(mcPaths(h) * h * 96).toBeLessThanOrEqual(Math.max(MC_PATH_STEP_BUDGET, MC_MIN_PATHS * h * 96));
    expect(DEFAULT_HORIZON_DAYS).toBe(7);
  });
});

describe("/api/pools/[address] with custom lo/hi/horizon", () => {
  const deps = () => {
    const snap = fakeSnapshot();
    const buildSnapshot = vi.fn(async () => snap);
    const getCore = vi.fn(async () => ({ asOf: "2026-01-01T00:00:00.000Z" }));
    return { buildSnapshot, getCore, d: { buildSnapshot, getCore } as never };
  };
  it("arbitrary values inside one quantum build once (cache not busted); the default view never touches the limiter", async () => {
    const { buildSnapshot, d } = deps();
    for (const lo of [150.21, 150.22, 150.24, 150.2449]) {
      const r = await poolResponse(req(), ADDR, new URLSearchParams({ lo: String(lo), hi: "180.04", horizon: "9.6" }), d);
      expect(r.status).toBe(200);
    }
    expect(buildSnapshot).toHaveBeenCalledTimes(1);
    expect(buildSnapshot.mock.calls[0]).toMatchObject([expect.anything(), { range: { lo: 150.2, hi: 180 }, horizonDays: 10, full: true }]);
    resetRateLimitForTests();
    for (let i = 0; i < 50; i++) expect((await poolResponse(req("198.51.100.1"), ADDR, new URLSearchParams(), d)).status).toBe(200); // default view
    for (let i = 0; i < 50; i++) expect((await poolResponse(req("198.51.100.1"), ADDR, new URLSearchParams({ horizon: "7" }), d)).status).toBe(200); // the page always sends the default horizon
  });
  it("is rate limited (429 with retry-after) once custom requests exceed the shared limit; bad input is 400 and not counted", async () => {
    const { d } = deps();
    for (let i = 0; i < 5; i++) expect((await poolResponse(req(), ADDR, new URLSearchParams({ horizon: "99" }), d)).status).toBe(400);
    for (let i = 0; i < LIMIT_PER_MINUTE; i++) expect((await poolResponse(req(), ADDR, new URLSearchParams({ lo: "100", hi: String(110 + i) }), d)).status).toBe(200);
    const r = await poolResponse(req(), ADDR, new URLSearchParams({ lo: "100", hi: "300" }), d);
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBeTruthy();
    expect((await poolResponse(req("192.0.2.9"), ADDR, new URLSearchParams({ lo: "100", hi: "300" }), d)).status).toBe(200); // another client is unaffected
  });
  it("unknown pool is a 400", async () => {
    expect((await poolResponse(req(), "nope", new URLSearchParams(), deps().d)).status).toBe(400);
  });
});

describe("/api/plan", () => {
  const mkBuild = () =>
    vi.fn(async () => {
      const snapshot = fakeSnapshot();
      return { snapshot, rows: stressPlan(planInputs(snapshot), 7, undefined, { paths: 20 }) };
    });
  const call = (body: unknown, build = mkBuild(), ip = "203.0.113.50") => planResponse(req(ip), body, build as never);
  const ok = { address: ADDR, lo: 225, hi: 275 };

  it("depositUsd sizes the baseline and the rows; omitted = infinitesimal (backwards compatible)", async () => {
    type Plan = { depositUsd: number | null; baselineYield: { netApr: number; dilution: number }; rows: { label: string; netApr: number }[]; sized: { feeShare: number; tvlFlag: boolean } | null; sizeTable: unknown[] };
    const inf = (await (await call(ok)).json()) as Plan;
    expect(inf.depositUsd).toBeNull();
    expect(inf.sized).toBeNull();
    expect(inf.baselineYield.dilution).toBe(1);
    expect(inf.sizeTable).toHaveLength(4);
    const sized = (await (await call({ ...ok, depositUsd: 50_000 })).json()) as Plan;
    expect(sized.depositUsd).toBe(50_000);
    expect(sized.baselineYield.netApr).toBeLessThan(inf.baselineYield.netApr);
    expect(sized.baselineYield.dilution).toBeLessThan(1);
    expect(sized.sized!.tvlFlag).toBe(true); // $50K on a $62K pool
    const base = sized.rows.find((r) => r.label === "Baseline")!;
    expect(base.netApr).toBeCloseTo(sized.baselineYield.netApr, 12);
    const direct = yieldModel(planInputs(fakeSnapshot()), 50_000);
    expect(direct.netApr).toBeCloseTo(sized.baselineYield.netApr, 12);
  });
  it("different deposits reuse one cached plan build (the Monte Carlo does not depend on size)", async () => {
    const build = mkBuild();
    for (const d of [1, 100, 5000, 5001, 12345.67, 9_999_999]) expect((await call({ ...ok, depositUsd: d }, build)).status).toBe(200);
    expect(build).toHaveBeenCalledTimes(1);
  });
  it("quantizes lo/hi/horizon before the key: values in one quantum build once", async () => {
    const build = mkBuild();
    const r = await call({ address: ADDR, lo: 225.01, hi: 275.04, horizonDays: 6.6 }, build);
    const j = (await r.json()) as { quantized: { lo: number; hi: number; horizonDays: number }; horizonDays: number };
    expect(j.quantized).toMatchObject({ lo: 225, hi: 275, horizonDays: 7 });
    for (const [lo, hi, h] of [[225.02, 275.03, 7.4], [224.99, 275.01, 7]]) await call({ address: ADDR, lo, hi, horizonDays: h }, build);
    expect(build).toHaveBeenCalledTimes(1);
    expect(build.mock.calls[0]).toMatchObject([expect.anything(), { lo: 225, hi: 275 }, 7]);
  });
  it.each([
    [{ ...ok, depositUsd: 0 }, /depositUsd/],
    [{ ...ok, depositUsd: 10_000_001 }, /depositUsd/],
    [{ ...ok, depositUsd: "abc" }, /depositUsd/],
    [{ ...ok, horizonDays: 31 }, /horizonDays/],
    [{ ...ok, horizonDays: 0 }, /horizonDays/],
    [{ ...ok, lo: 275, hi: 225 }, /greater than lo/],
    [{ address: "nope", lo: 1, hi: 2 }, /Unknown pool/],
    [null, /JSON object/],
  ])("rejects %j with 400", async (body, msg) => {
    const build = mkBuild();
    const r = await call(body, build);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toMatch(msg);
    expect(build).not.toHaveBeenCalled();
  });
  it("429 on the 21st request in a minute, from the shared limiter; retry-after is set", async () => {
    const build = mkBuild();
    for (let i = 0; i < LIMIT_PER_MINUTE; i++) expect((await call(ok, build)).status).toBe(200);
    const r = await call(ok, build);
    expect(LIMIT_PER_MINUTE).toBe(20);
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(build).toHaveBeenCalledTimes(1);
  });
});
