import { describe, expect, it } from "vitest";
import { DQ, computeDataQuality, dqSummary, hasBadFlag, pooledReturns, rankRows, sigmaOutliers, type DataQuality, type DqInputs } from "../src/lib/dataQuality";
import { INDEXING_LAG_SEC } from "../src/lib/candles5m";
import { SECONDS_PER_YEAR, subsampledSigma } from "../src/lib/lvr";
import type { Candle } from "../src/lib/coingecko";

const NOW = 1_800_000_000; // unix seconds; the read time of the core
const END = Math.floor((NOW - 120) / 300) * 300; // last 5m slot boundary the coverage check counts (indexing lag 120 s)

/** n consecutive 5m candles, the newest one closing at END - lagSec (default: the last complete slot), each with quote volume `v`, flat price `p`. */
function candles(n: number, opts: { v?: number; p?: number; lagSec?: number } = {}): Candle[] {
  const out: Candle[] = [];
  const newestT = END - 300 - (opts.lagSec ?? 0);
  for (let k = n - 1; k >= 0; k--) out.push({ t: newestT - 300 * k, o: opts.p ?? 100, h: opts.p ?? 100, l: opts.p ?? 100, c: opts.p ?? 100, v: opts.v ?? 1 });
  return out;
}
const base = (over: Partial<DqInputs> = {}): DqInputs => ({ c5: candles(288), nowSec: NOW, coingeckoPoolPrice: 100, onchainPrice: 100, volume24hUsd: 288, tvlUsd: 100_000, quoteUsd: 1, ...over });
const flag = (dq: DataQuality, key: string) => dq.flags.find((f) => f.key === key);

describe("data-quality constants", () => {
  it("thresholds are the ones asked for", () => {
    expect([DQ.STALE_WARN_SEC, DQ.STALE_BAD_SEC]).toEqual([1800, 7200]);
    expect([DQ.PRICE_GAP_WARN_BPS, DQ.PRICE_GAP_BAD_BPS]).toEqual([50, 200]);
    expect([DQ.VOLUME_MISMATCH_WARN, DQ.VOLUME_MISMATCH_BAD]).toEqual([0.15, 0.4]);
    expect([DQ.TURNOVER_WARN, DQ.TURNOVER_BAD, DQ.LOW_TVL_WARN_USD]).toEqual([5, 10, 25_000]);
    expect([DQ.OUTLIER_TRIM_FRACTION, DQ.OUTLIER_WARN_RATIO, DQ.COVERAGE_WARN]).toEqual([0.001, 0.15, 0.9]);
    expect(DQ.INDEXING_LAG_SEC).toBe(INDEXING_LAG_SEC); // not imported (client-safe), so keep the copy honest
  });
  it("a clean pool has no flags", () => {
    const dq = computeDataQuality(base());
    expect(dq.flags).toEqual([]);
    expect(dq.worst).toBe("ok");
    expect(dq.metrics.coverage24h).toBe(1);
    expect(dq.metrics.volumeMismatch).toBeCloseTo(1 / 288, 12); // 287 candles open inside [now - 24h, now]: the oldest of the 288 slots opened before the window
    expect(dq.metrics.newestCandleAgeSec).toBe(NOW - END);
  });
});

describe("(a) stale candles", () => {
  it("age is measured from the newest candle's close", () => {
    const dq = computeDataQuality(base({ c5: candles(288, { lagSec: 1500 }) })); // closes 1500 s before END: age = NOW - END + 1500 (<= 1920 s)
    expect(dq.metrics.newestCandleAgeSec).toBe(NOW - END + 1500);
  });
  it("warn above 30 min, bad above 2 h, nothing below", () => {
    expect(flag(computeDataQuality(base({ c5: candles(288, { lagSec: 1200 }) })), "stale-candles")).toBeUndefined(); // age 1500 s = 25 min
    const w = flag(computeDataQuality(base({ c5: candles(288, { lagSec: 1600 }) })), "stale-candles")!; // age 1900 s = 32 min
    expect(w.severity).toBe("warn");
    expect(w.reason).toMatch(/newest 5m candle closed \d+ min ago/);
    const b = flag(computeDataQuality(base({ c5: candles(288, { lagSec: 7300 }) })), "stale-candles")!;
    expect(b.severity).toBe("bad");
    expect(b.values.newestCandleAgeSec).toBe(NOW - END + 7300);
  });
  it("no candles at all is bad", () => {
    const dq = computeDataQuality(base({ c5: [] }));
    expect(flag(dq, "stale-candles")!.severity).toBe("bad");
    expect(dq.worst).toBe("bad");
  });
});

describe("(b) price gap, CoinGecko pool price vs on-chain price", () => {
  it.each([
    [100.4, null], // 40 bps
    [100.6, "warn"], // 60 bps
    [99.4, "warn"], // -60 bps
    [102.5, "bad"], // 250 bps
    [97, "bad"], // -300 bps
  ])("CoinGecko %s vs on-chain 100: %s", (cg, sev) => {
    const f = flag(computeDataQuality(base({ coingeckoPoolPrice: cg })), "price-gap");
    expect(f?.severity ?? null).toBe(sev);
    if (f) {
      expect(f.values.gapBps).toBeCloseTo(Math.abs(cg / 100 - 1) * 1e4, 9);
      expect(f.reason).toContain("bps");
    }
  });
  it("a missing price is a warning, not a pass", () => {
    expect(flag(computeDataQuality(base({ coingeckoPoolPrice: NaN })), "price-gap")!.severity).toBe("warn");
  });
});

describe("(c) volume consistency: CoinGecko h24 vs the sum of 288 5m candles", () => {
  // 287 of the 288 candles open inside [now - 24h, now]: candle sum = 287 quote units x $1 = $287
  it.each([
    [287, null], // equal
    [270, null], // 287/270 - 1 = 6.3%
    [250, null], // 14.8%: just under the threshold
    [240, "warn"], // 19.6%
    [350, "warn"], // 287/350 - 1 = -18%
    [200, "bad"], // 43.5%
    [1000, "bad"], // -71.3%
  ])("h24 = $%s -> %s", (h24, sev) => {
    const dq = computeDataQuality(base({ volume24hUsd: h24 }));
    const f = flag(dq, "volume-mismatch");
    expect(f?.severity ?? null).toBe(sev);
    if (f) expect(f.values.mismatch).toBeCloseTo(Math.abs(287 / h24 - 1), 12);
  });
  it("uses the quote USD price: 287 units x $2 = $574 vs h24 $574 is clean", () => {
    expect(flag(computeDataQuality(base({ quoteUsd: 2, volume24hUsd: 574 })), "volume-mismatch")).toBeUndefined();
  });
  it("only the last 24h of candles count", () => {
    const old: Candle[] = [{ t: NOW - 3 * 86400, o: 1, h: 1, l: 1, c: 1, v: 1e9 }];
    expect(flag(computeDataQuality(base({ c5: [...old, ...candles(288)] })), "volume-mismatch")).toBeUndefined();
  });
  it("h24 = 0 with traded candles is bad; no quote price is a warning", () => {
    expect(flag(computeDataQuality(base({ volume24hUsd: 0 })), "volume-mismatch")!.severity).toBe("bad");
    expect(flag(computeDataQuality(base({ quoteUsd: 0 })), "volume-mismatch")!.severity).toBe("warn");
  });
});

describe("(d) turnover and TVL floor", () => {
  it.each([
    [400_000, null], // 4x
    [600_000, "warn"], // 6x
    [1_100_000, "bad"], // 11x
  ])("24h volume %s on $100K TVL -> %s", (vol, sev) => {
    const f = flag(computeDataQuality(base({ volume24hUsd: vol })), "turnover");
    expect(f?.severity ?? null).toBe(sev);
    if (f) expect(f.values.turnover).toBeCloseTo(vol / 100_000, 12);
  });
  it("TVL below $25K is a warning, at or above is clean", () => {
    expect(flag(computeDataQuality(base({ tvlUsd: 24_999 })), "low-tvl")!.severity).toBe("warn");
    expect(flag(computeDataQuality(base({ tvlUsd: 25_000 })), "low-tvl")).toBeUndefined();
  });
  it("TVL missing is bad (turnover cannot be computed)", () => {
    expect(flag(computeDataQuality(base({ tvlUsd: 0 })), "turnover")!.severity).toBe("bad");
  });
});

describe("(f) coverage of the last 24h", () => {
  it.each([
    [288, null], // 100%
    [260, null], // 90.3%
    [258, "warn"], // 89.6%
    [100, "warn"],
  ])("%s of 288 intervals have a candle -> %s", (n, sev) => {
    const dq = computeDataQuality(base({ c5: candles(n), volume24hUsd: n })); // keep volume consistent so only coverage can fire
    expect(flag(dq, "coverage")?.severity ?? null).toBe(sev);
    expect(dq.metrics.coverage24h).toBeCloseTo(n / 288, 12);
  });
  it("candles older than 24h and the still-forming interval do not count", () => {
    const c = [...candles(280), { t: END + 300, o: 1, h: 1, l: 1, c: 1, v: 1 }, { t: END - 86400 - 300, o: 1, h: 1, l: 1, c: 1, v: 1 }];
    expect(computeDataQuality(base({ c5: c })).metrics.coverage24h).toBeCloseTo(280 / 288, 12);
  });
});

// ---- (e) outliers: 7 days of 5m candles from a deterministic small-noise path ----
function path(n: number, spike?: { at: number; factor: number }): Candle[] {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5) * 2; // uniform [-1, 1)
  const out: Candle[] = [];
  let p = 100;
  const t0 = END - 300 * n;
  for (let i = 0; i < n; i++) {
    p *= Math.exp(0.0015 * rnd());
    const c = spike && i === spike.at ? p * spike.factor : p; // one bad close, the path itself is not moved
    out.push({ t: t0 + 300 * i, o: c, h: c, l: c, c, v: 1 });
  }
  return out;
}

describe("(e) return outliers: sigma with and without the largest 0.1% of 30m returns", () => {
  const N = 2016; // 7 days
  it("pooled returns reproduce subsampledSigma exactly (same construction)", () => {
    const c = path(N);
    const o = sigmaOutliers(c);
    expect(o.sigmaFull).toBe(subsampledSigma(c, { sampleSec: 1800 }).sigma);
    expect(o.returns).toBe(subsampledSigma(c, { sampleSec: 1800 }).returns);
  });
  it("hand check on a tiny series: log returns and elapsed time per return", () => {
    const c: Candle[] = [100, 110, 99, 99].map((p, k) => ({ t: 1000 * 300 + k * 300, o: p, h: p, l: p, c: p, v: 1 }));
    const { returns } = pooledReturns(c, 300, 300);
    expect(returns.map((x) => x.dt)).toEqual([300, 300, 300]);
    expect(returns[0].r).toBeCloseTo(Math.log(1.1), 12);
    expect(returns[1].r).toBeCloseTo(Math.log(0.9), 12);
    expect(returns[2].r).toBeCloseTo(0, 12);
  });
  it("trims max(1, floor(0.1%)) of the returns and drops their elapsed time with them; the trimmed sigma is recomputed from the rest", () => {
    const c = path(N, { at: 1000, factor: 1.25 });
    const { returns } = pooledReturns(c);
    const o = sigmaOutliers(c);
    expect(o.returns).toBe(returns.length);
    expect(o.trimmed).toBe(Math.max(1, Math.floor(0.001 * returns.length)));
    const sorted = [...returns].sort((a, b) => Math.abs(b.r) - Math.abs(a.r));
    const keep = sorted.slice(o.trimmed);
    const sumSq = keep.reduce((a, x) => a + x.r * x.r, 0);
    const secs = keep.reduce((a, x) => a + x.dt, 0);
    expect(o.sigmaTrimmed).toBeCloseTo(Math.sqrt((sumSq / secs) * SECONDS_PER_YEAR), 12);
    expect(o.largest[0].absLogReturn).toBeCloseTo(Math.abs(sorted[0].r), 12);
    expect(o.largest.length).toBeLessThanOrEqual(5);
  });
  it("one bad 25% close inflates sigma far past the threshold: flagged, headline sigma untouched", () => {
    const c = path(N, { at: 1000, factor: 1.25 });
    const dq = computeDataQuality(base({ c5: c }));
    const f = flag(dq, "sigma-outliers")!;
    expect(f).toBeDefined();
    expect(["warn", "bad"]).toContain(f.severity);
    expect(f.reason).toContain("σ is driven by a few extreme returns");
    expect(f.values.sigmaFull as number).toBeGreaterThan(f.values.sigmaTrimmed as number);
    expect(dq.metrics.outliers.sigmaFull).toBe(subsampledSigma(c, { sampleSec: 1800 }).sigma); // the flag never changes the headline number
    expect(dq.metrics.outliers.ratio!).toBeGreaterThan(DQ.OUTLIER_BAD_RATIO);
    expect(f.severity).toBe("bad");
  });
  it("the same path without the spike is not flagged", () => {
    const o = sigmaOutliers(path(N));
    expect(o.ratio!).toBeLessThan(DQ.OUTLIER_WARN_RATIO);
    expect(flag(computeDataQuality(base({ c5: path(N) })), "sigma-outliers")).toBeUndefined();
  });
  it("too little data gives NaN sigma and no flag (never a made-up number)", () => {
    const o = sigmaOutliers(path(20));
    expect(Number.isNaN(o.sigmaFull)).toBe(true);
    expect(o.ratio).toBeNull();
    expect(flag(computeDataQuality(base({ c5: path(20) })), "sigma-outliers")).toBeUndefined();
  });
});

describe("ranking rule: bad-flag rows are ranked last, only by net yield, never hidden", () => {
  const mk = (name: string, net: number, worst: DataQuality["worst"]) => ({ name, net, dataQuality: { worst } as DataQuality });
  const rows = [mk("badTop", 50, "bad"), mk("clean10", 10, "ok"), mk("warn30", 30, "warn"), mk("cleanNaN", NaN, "ok"), mk("badNaN", NaN, "bad"), mk("clean5", 5, "ok"), mk("bad20", 20, "bad")];
  it("clean and warn rows first by net yield, then rows without a number, then bad rows by net yield (those without a number last)", () => {
    const r = rankRows(rows, (x) => x.net, (x) => x.dataQuality).map((x) => x.name);
    expect(r).toEqual(["warn30", "clean10", "clean5", "cleanNaN", "badTop", "bad20", "badNaN"]);
    expect(r).toHaveLength(rows.length); // nothing hidden
  });
  it("does not mutate its input and treats a missing data-quality object as clean", () => {
    const copy = [...rows];
    rankRows(rows, (x) => x.net, (x) => x.dataQuality);
    expect(rows).toEqual(copy);
    type Row = { n: string; net: number; dataQuality?: DataQuality };
    const r = rankRows<Row>([{ n: "a", net: 1 }, { n: "b", net: 2, dataQuality: { worst: "bad" } as DataQuality }], (x) => x.net, (x) => x.dataQuality);
    expect(r[0].n).toBe("a");
    expect(hasBadFlag(undefined)).toBe(false);
  });
  it("summary counts pools by worst severity", () => {
    const s = dqSummary([{ name: "a", dataQuality: { worst: "bad", flags: [{ key: "stale-candles" }] } as DataQuality }, { name: "b", dataQuality: { worst: "warn", flags: [{ key: "coverage" }] } as DataQuality }, { name: "c", dataQuality: { worst: "ok", flags: [] } as unknown as DataQuality }]);
    expect([s.pools, s.withBad, s.withWarn, s.clean]).toEqual([3, 1, 1, 1]);
    expect(s.byPool[0]).toEqual({ name: "a", worst: "bad", flags: ["stale-candles"] });
  });
});
