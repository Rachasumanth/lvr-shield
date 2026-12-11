import { describe, expect, it, vi } from "vitest";
import { breakevenVolumeQuotePerYear, divergenceSeries, regimeSigma, replayDowntime, seriesSigma, sigmaSet, simulateDowntime, subsampledSigma, yieldModel, SECONDS_PER_YEAR } from "../src/lib/lvr";
import { regimeYieldTable } from "../src/lib/regimeYield";
import { divergence24h, MIN_DIVERGENCE_SAMPLES } from "../src/lib/board";
import type { Candle } from "../src/lib/coingecko";

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gaussFrom = (r: () => number) => () => {
  let u = 0;
  while (u === 0) u = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
};

/** 5m candles (open time t) whose CLOSES are exp(latent log price + iid noise). sigmaAt(t) gives the true annualized sigma. */
function synth(opts: { days: number; sigmaAt: (tSec: number) => number; noiseSd?: number; startSec?: number; seed?: number; drop?: number }): Candle[] {
  const g = gaussFrom(rng(opts.seed ?? 1));
  const u = rng((opts.seed ?? 1) + 99);
  const start = opts.startSec ?? Date.UTC(2026, 6, 13) / 1000; // Mon 2026-07-13 00:00 UTC
  const n = Math.round((opts.days * 86400) / 300);
  let x = Math.log(100);
  const out: Candle[] = [];
  for (let i = 0; i < n; i++) {
    const t = start + i * 300;
    const sg = opts.sigmaAt(t);
    x += -0.5 * sg * sg * (300 / SECONDS_PER_YEAR) + sg * Math.sqrt(300 / SECONDS_PER_YEAR) * g();
    const obs = x + (opts.noiseSd ?? 0) * g();
    if (opts.drop && u() < opts.drop) continue;
    const c = Math.exp(obs);
    out.push({ t, o: c, h: c, l: c, c, v: 1000 });
  }
  return out;
}

describe("robust sigma (subsampled realized variance)", () => {
  const TRUE = 0.8;
  const noisy = synth({ days: 40, sigmaAt: () => TRUE, noiseSd: 0.0015 });

  it("is close to the true sigma while the naive 5m estimate is biased upward", () => {
    const robust = subsampledSigma(noisy, { sampleSec: 1800 });
    const r60 = subsampledSigma(noisy, { sampleSec: 3600 });
    const naive = subsampledSigma(noisy, { sampleSec: 300 });
    expect(Math.abs(robust.sigma / TRUE - 1)).toBeLessThan(0.1);
    expect(Math.abs(r60.sigma / TRUE - 1)).toBeLessThan(0.1);
    expect(naive.sigma / TRUE).toBeGreaterThan(1.2); // microstructure noise inflates 5m variance by ~74% here
    expect(robust.sigma).toBeLessThan(naive.sigma);
    expect(Math.abs(robust.sigma - TRUE)).toBeLessThan(Math.abs(naive.sigma - TRUE) / 2);
    expect(robust.offsets).toBe(6);
    expect(r60.offsets).toBe(12);
  });

  it("matches the true sigma on a noise-free series (estimator is unbiased without noise)", () => {
    const clean = synth({ days: 40, sigmaAt: () => TRUE, seed: 5 });
    expect(Math.abs(subsampledSigma(clean, { sampleSec: 1800 }).sigma / TRUE - 1)).toBeLessThan(0.05);
    expect(Math.abs(subsampledSigma(clean, { sampleSec: 300 }).sigma / TRUE - 1)).toBeLessThan(0.05);
  });

  it("handles missing candles with real elapsed time (no filling, no bias)", () => {
    const gappy = synth({ days: 40, sigmaAt: () => TRUE, seed: 7, drop: 0.35 });
    expect(gappy.length).toBeLessThan(40 * 288 * 0.7);
    const e = subsampledSigma(gappy, { sampleSec: 1800 });
    expect(Math.abs(e.sigma / TRUE - 1)).toBeLessThan(0.08);
    // dividing by the nominal 30m instead of the real elapsed time would overstate sigma; real dt keeps it unbiased
    expect(e.seconds / e.returns).toBeGreaterThan(1800); // some returns span more than one grid step
  });

  it("uses only pairs of existing grid points and divides by their real dt (exact)", () => {
    // close times 0, 1800, [3600 missing], 5400 on one grid offset; candle open = close - 300
    const px = (c: number) => c;
    const closes: [number, number][] = [[1800, 100], [3600 + 1800, 102], [7200 + 1800, 101]];
    const cs: Candle[] = closes.map(([tc, c]) => ({ t: tc - 300, o: px(c), h: px(c), l: px(c), c, v: 1 }));
    // grid points at 1800, 5400, 9000 (the 3600-multiples between are absent) -> two returns, each dt = 3600
    const e = subsampledSigma(cs, { sampleSec: 1800, minPerOffset: 0, maxGapSec: 7200 });
    const r1 = Math.log(102 / 100);
    const r2 = Math.log(101 / 102);
    expect(e.returns).toBe(2);
    expect(e.seconds).toBe(7200);
    expect(e.sigma).toBeCloseTo(Math.sqrt(((r1 * r1 + r2 * r2) / 7200) * SECONDS_PER_YEAR), 10);
    // beyond the gap cap the pair is dropped, not filled
    expect(subsampledSigma(cs, { sampleSec: 1800, minPerOffset: 0, maxGapSec: 1800 }).returns).toBe(0);
  });

  it("reports insufficient data (NaN) instead of a number when there are too few returns", () => {
    const few = noisy.slice(0, 60);
    expect(subsampledSigma(few, { sampleSec: 1800 }).sigma).toBeNaN();
    expect(subsampledSigma([], { sampleSec: 1800 }).sigma).toBeNaN();
  });

  it("sigmaSet exposes estimator, sampling, offsets, window, returns and flags robust vs reference > 25%", () => {
    const start = noisy[0].t;
    const refOf = (scale: number): [number, number][] => {
      const g = gaussFrom(rng(3));
      const out: [number, number][] = [];
      let x = Math.log(100);
      for (let i = 0; i <= 24 * 30; i++) {
        out.push([(start + i * 3600) * 1000, Math.exp(x)]);
        x += scale * TRUE * Math.sqrt(3600 / SECONDS_PER_YEAR) * g();
      }
      return out;
    };
    const ok = sigmaSet(noisy, refOf(1));
    expect(ok.estimator).toMatch(/Subsampled realized variance/);
    expect(ok.sampleSec).toBe(1800);
    expect(ok.offsets).toBe(6);
    expect(ok.returns).toBeGreaterThan(1000);
    expect(ok.window.from).toBeTruthy();
    expect(ok.naive5m).toBeGreaterThan(ok.robust);
    expect(ok.reference).toBeGreaterThan(0.6);
    expect(ok.flagged).toBe(false);
    const bad = sigmaSet(noisy, refOf(0.5)); // reference series 2x calmer than the pool
    expect(bad.flagged).toBe(true);
    expect(bad.robustVsReferencePct).toBeGreaterThan(25);
    const none = sigmaSet(noisy, null);
    expect(none.reference).toBeNaN();
    expect(none.flagged).toBe(false);
  });

  it("seriesSigma uses real dt between hourly reference points and clips to the window", () => {
    const hourly: [number, number][] = Array.from({ length: 200 }, (_, i) => [i * 3600_000, 100 * Math.exp(0.001 * (i % 2 ? 1 : -1) * i * 0)] as [number, number]);
    expect(seriesSigma(hourly).sigma).toBe(0); // flat series
    const alt: [number, number][] = Array.from({ length: 200 }, (_, i) => [i * 3600_000, i % 2 ? 101 : 100]);
    const e = seriesSigma(alt, 10 * 3600, 60 * 3600);
    expect(e.returns).toBe(50);
    expect(e.sigma).toBeCloseTo(Math.sqrt((Math.log(1.01) ** 2 / 3600) * SECONDS_PER_YEAR), 6);
  });
});

describe("regime sigma uses the same robust estimator", () => {
  it("recovers different true sigmas for market hours vs off-hours/weekend", async () => {
    const { usRegime } = await import("../src/lib/regime");
    const sigmaAt = (t: number) => (usRegime((t + 150) * 1000) === "us-market-hours" ? 0.6 : 0.3);
    const cs = synth({ days: 28, sigmaAt, seed: 11 });
    const m = regimeSigma(cs, "us-market-hours");
    const o = regimeSigma(cs, "off-or-weekend");
    expect(Math.abs(m.sigma / 0.6 - 1)).toBeLessThan(0.1);
    expect(Math.abs(o.sigma / 0.3 - 1)).toBeLessThan(0.1);
    // too little data in one regime -> insufficient (NaN), not a made-up number
    expect(regimeSigma(cs.slice(0, 288), "weekend").sigma).toBeNaN();
  });
});

describe("break-even volume and range-width invariance", () => {
  const base = { P: 100, Lactive: 1e6, sigma: 0.8, feeRate: 0.0004, protocolFeeRate: 1300, volumeQuotePerYear: 5e8 };
  it("net yield is exactly 0 at the break-even volume and coverage = fee APR / LVR drag", () => {
    const v = breakevenVolumeQuotePerYear(base);
    expect(v).toBeCloseTo((0.64 * 1e6 * 10) / (4 * 0.0004 * 0.87), 4);
    const at = yieldModel({ ...base, Pa: 90, Pb: 110, volumeQuotePerYear: v });
    expect(at.netApr).toBeCloseTo(0, 10);
    const y = yieldModel({ ...base, Pa: 90, Pb: 110 });
    expect(y.volumeCoverage).toBeCloseTo(y.feeApr / y.lvrDrag, 10);
    expect(y.breakevenVolumeQuotePerYear).toBeCloseTo(v, 4);
  });
  it("fee APR / LVR drag is invariant to range width, so width cannot change the sign of net yield", () => {
    const widths = [0.02, 0.05, 0.1, 0.25, 0.5, 0.99];
    const ys = widths.map((w) => yieldModel({ ...base, Pa: 100 * (1 - w), Pb: 100 * (1 + w) }));
    const ratio = ys[0].feeApr / ys[0].lvrDrag;
    for (const y of ys) {
      expect(y.feeApr / y.lvrDrag).toBeCloseTo(ratio, 10);
      expect(Math.sign(y.netApr)).toBe(Math.sign(ys[0].netApr));
    }
    // magnitude does scale: narrower range => larger |net yield|
    expect(Math.abs(ys[0].netApr)).toBeGreaterThan(Math.abs(ys[ys.length - 1].netApr));
    // the sign flips with volume (or sigma), not width
    const hi = yieldModel({ ...base, Pa: 90, Pb: 110, volumeQuotePerYear: 5e9 });
    const lo = yieldModel({ ...base, Pa: 90, Pb: 110, volumeQuotePerYear: 5e6 });
    expect(hi.netApr).toBeGreaterThan(0);
    expect(lo.netApr).toBeLessThan(0);
  });
  it("breakeven volume is unaffected by out-of-range (range-independent)", () => {
    expect(yieldModel({ ...base, Pa: 120, Pb: 130 }).breakevenVolumeQuotePerYear).toBeCloseTo(breakevenVolumeQuotePerYear(base), 4);
  });
});

describe("downtime replay (OHLC high/low) and Monte Carlo on the same horizon", () => {
  const hourly = (n: number, f: (i: number) => { o: number; h: number; l: number; c: number }): Candle[] => Array.from({ length: n }, (_, i) => ({ t: 1_700_000_000 + i * 3600, v: 1, ...f(i) }));
  it("returns insufficient history when non-overlapping windows < 10 or history < horizon", () => {
    const flat = hourly(24 * 30, () => ({ o: 100, h: 100, l: 100, c: 100 }));
    const r = replayDowntime(flat, 0.9, 1.1, 7 * 86400);
    expect(r.sufficient).toBe(false);
    expect(r.nonOverlapping).toBe(4);
    expect(r.outOfRangeFraction).toBeNaN();
    expect(r.reason).toMatch(/non-overlapping/);
    const shortHist = replayDowntime(flat.slice(0, 48), 0.9, 1.1, 7 * 86400);
    expect(shortHist.sufficient).toBe(false);
    expect(shortHist.reason).toMatch(/shorter than the horizon/);
  });
  it("flat prices: 0% out of range with a sufficient number of windows", () => {
    const flat = hourly(24 * 90, () => ({ o: 100, h: 100, l: 100, c: 100 }));
    const r = replayDowntime(flat, 0.9, 1.1, 7 * 86400);
    expect(r.sufficient).toBe(true);
    expect(r.nonOverlapping).toBe(12);
    expect(r.windows).toBe(24 * 90 - 168 + 1);
    expect(r.outOfRangeFraction).toBe(0);
    expect(r.breachRate).toBe(0);
  });
  it("detects a breach from a candle's high/low even when every close stays inside the range", () => {
    const spiky = hourly(24 * 90, (i) => (i % 24 === 5 ? { o: 100, h: 115, l: 99, c: 101 } : { o: 100, h: 100.5, l: 99.5, c: 100 }));
    const r = replayDowntime(spiky, 0.9, 1.1, 7 * 86400);
    expect(r.breachRate).toBeGreaterThan(0.99); // every 7d window contains a spike above +10%
    expect(r.upperBound).toBeGreaterThan(r.lowerBound);
    expect(r.lowerBound).toBe(0); // no candle lies ENTIRELY outside the range
    expect(r.outOfRangeFraction).toBeGreaterThan(0);
    expect(r.outOfRangeFraction).toBeLessThan(r.upperBound);
    const closeOnly = hourly(24 * 90, (i) => (i % 24 === 5 ? { o: 100, h: 101, l: 99, c: 101 } : { o: 100, h: 100.5, l: 99.5, c: 100 }));
    expect(replayDowntime(closeOnly, 0.9, 1.1, 7 * 86400).breachRate).toBe(0);
  });
  it("carries missing hours flat instead of inventing prices", () => {
    const base = hourly(24 * 90, () => ({ o: 100, h: 100, l: 100, c: 100 }));
    const r = replayDowntime(base.filter((_, i) => i % 3 === 0), 0.9, 1.1, 7 * 86400, { toSec: base[base.length - 1].t + 3600 });
    expect(r.sufficient).toBe(true);
    expect(r.outOfRangeFraction).toBe(0);
  });
  it("agrees with the Monte Carlo on constant-sigma synthetic data at the same horizon and sigma", () => {
    const sg = 0.8;
    const g = gaussFrom(rng(21));
    const dt = 900 / SECONDS_PER_YEAR;
    let x = Math.log(100);
    const cs: Candle[] = [];
    for (let h = 0; h < 24 * 1500; h++) {
      const open = Math.exp(x);
      let hi = open;
      let lo = open;
      for (let k = 0; k < 4; k++) {
        x += -0.5 * sg * sg * dt + sg * Math.sqrt(dt) * g();
        hi = Math.max(hi, Math.exp(x));
        lo = Math.min(lo, Math.exp(x));
      }
      cs.push({ t: 1_700_000_000 + h * 3600, o: open, h: hi, l: lo, c: Math.exp(x), v: 1 });
    }
    const horizonDays = 7;
    const replay = replayDowntime(cs, 0.9, 1.1, horizonDays * 86400);
    const sim = simulateDowntime(100, 90, 110, sg, horizonDays, 2000, 3);
    expect(replay.sufficient).toBe(true);
    expect(replay.nonOverlapping).toBeGreaterThan(200);
    expect(Math.abs(replay.outOfRangeFraction - sim.outOfRangeFraction)).toBeLessThan(0.06);
    expect(replay.lowerBound).toBeLessThanOrEqual(replay.outOfRangeFraction);
    expect(replay.upperBound).toBeGreaterThanOrEqual(replay.outOfRangeFraction);
  });
});

describe("divergence", () => {
  const c = (t: number, p: number): Candle => ({ t, o: p, h: p, l: p, c: p, v: 1 });
  it("compares a candle's close with the reference at the close time (open + candle length)", () => {
    const s = divergenceSeries([c(0, 101)], [[0, 50], [300_000, 100]], 60_000, 300);
    expect(s).toHaveLength(1);
    expect(s[0].bps).toBeCloseTo(100, 8);
  });
  it("reports n/a (insufficient, NaN stats, no fake zeros) with too few samples and numbers with enough", () => {
    const now = Date.now();
    const pool: Candle[] = Array.from({ length: 10 }, (_, i) => c(Math.floor(now / 1000) - 3600 + i * 300, 100.1));
    const ref: [number, number][] = pool.map((x) => [(x.t + 300) * 1000, 100]);
    const few = divergence24h(pool, ref);
    expect(few.sufficient).toBe(false);
    expect(few.n).toBe(10);
    expect(few.meanAbsBps).toBeNaN();
    const many: Candle[] = Array.from({ length: 100 }, (_, i) => c(Math.floor(now / 1000) - 100 * 300 + i * 300 - 600, 100.1));
    const refMany: [number, number][] = many.map((x) => [(x.t + 300) * 1000, 100]);
    const ok = divergence24h(many, refMany);
    expect(ok.n).toBeGreaterThanOrEqual(MIN_DIVERGENCE_SAMPLES);
    expect(ok.sufficient).toBe(true);
    expect(ok.meanAbsBps).toBeCloseTo(10, 6);
    expect(divergence24h(many, []).sufficient).toBe(false);
  });
});

describe("regime yield table", () => {
  it("splits sigma, volume and net APR by regime; marks thin regimes insufficient", () => {
    const start = Date.UTC(2026, 6, 13) / 1000;
    const days = 7;
    // volume 5x higher during market hours; sigma 2x higher during market hours
    const g = gaussFrom(rng(31));
    let x = Math.log(100);
    const cs: Candle[] = [];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const reg = (t: number) => (new Date((t + 150) * 1000).getUTCHours() >= 13.5 && new Date((t + 150) * 1000).getUTCHours() < 20 && new Date((t + 150) * 1000).getUTCDay() % 6 !== 0 ? "m" : "o");
    for (let t = start; t < start + days * 86400; t += 300) {
      const sg = reg(t) === "m" ? 0.8 : 0.4;
      x += -0.5 * sg * sg * (300 / SECONDS_PER_YEAR) + sg * Math.sqrt(300 / SECONDS_PER_YEAR) * g();
      cs.push({ t, o: Math.exp(x), h: Math.exp(x), l: Math.exp(x), c: Math.exp(x), v: reg(t) === "m" ? 5000 : 1000 });
    }
    const T = regimeYieldTable(cs, { fromSec: start, toSec: start + days * 86400 }, { P: 100, Pa: 90, Pb: 110, L: 1e5, feeRate: 0.0004, protocolFeeRate: 1300, quoteUsd: 1 });
    const get = (k: string) => T.rows.find((r) => r.key === k)!;
    expect(T.rows.map((r) => r.key)).toEqual(["all", "us-market-hours", "off-or-weekend", "off-hours", "weekend"]);
    expect(get("us-market-hours").status).toBe("ok");
    expect(get("off-or-weekend").status).toBe("ok");
    expect(get("us-market-hours").timeShare + get("off-or-weekend").timeShare).toBeCloseTo(1, 6);
    expect(get("us-market-hours").volumeUsdPerDay / get("off-or-weekend").volumeUsdPerDay).toBeGreaterThan(3); // 5x per candle, ~DST offset aside
    expect(get("us-market-hours").sigma).toBeGreaterThan(get("off-or-weekend").sigma * 1.5);
    for (const r of T.rows.filter((x) => x.status === "ok")) {
      expect(Number.isFinite(r.netApr)).toBe(true);
      expect(r.netApr).toBeCloseTo(r.feeApr - r.lvrDrag, 10);
    }
    expect(T.marketVsOff).not.toBeNull();
    // one-day window on a Monday: no weekend time at all -> insufficient, with a reason
    const oneDay = regimeYieldTable(cs.slice(0, 288), { fromSec: start, toSec: start + 86400 }, { P: 100, Pa: 90, Pb: 110, L: 1e5, feeRate: 0.0004, protocolFeeRate: 1300, quoteUsd: 1 });
    const wk = oneDay.rows.find((r) => r.key === "weekend")!;
    expect(wk.status).toBe("insufficient");
    expect(wk.reason).toBeTruthy();
    expect(wk.netApr).toBeNaN();
  });
});

describe("sibling discovery validation", () => {
  it("keeps only Orca pools of the exact pair, valid addresses, at most 5, and never offers staging for non-curated pools", async () => {
    vi.resetModules();
    const SOL = "So11111111111111111111111111111111111111112";
    const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const OTHER = "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs";
    const mk = (a: string, dex: string, base: string, quote: string, tvl: number) => ({
      id: `solana_${a}`,
      attributes: { address: a, name: "SOL / USDC", base_token_price_usd: "100", quote_token_price_usd: "1", base_token_price_quote_token: "100", reserve_in_usd: String(tvl), volume_usd: { h24: "1000000" }, price_change_percentage: { h24: "0" }, pool_created_at: "2026-01-01T00:00:00Z" },
      relationships: { base_token: { data: { id: `solana_${base}` } }, quote_token: { data: { id: `solana_${quote}` } }, dex: { data: { id: dex } } },
    });
    const SELF = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";
    const pools = [
      mk(SELF, "orca", SOL, USDC, 1e7),
      ...Array.from({ length: 7 }, (_, i) => mk(`Sib${i + 1}${"x".repeat(36)}`, "orca", USDC, SOL, 1e6 - i)),
      mk("RaydiumPool" + "y".repeat(30), "raydium-clmm", SOL, USDC, 9e9), // wrong dex
      mk("WrongPair" + "w".repeat(30), "orca", SOL, OTHER, 9e9), // wrong pair
      mk("bad0address", "orca", SOL, USDC, 9e9), // invalid base58 (contains 0) / too short
    ];
    vi.doMock("../src/lib/coingecko", () => ({
      getTokenPools: async (_m: string, page: number) => ({ data: page === 1 ? pools : [] }),
      getPoolOhlcv: async () => synth({ days: 7, sigmaAt: () => 0.8, seed: 2 }),
      getPool: async () => ({ data: pools[0] }),
    }));
    vi.doMock("../src/lib/orca", async (orig) => {
      const real = await orig<typeof import("../src/lib/orca")>();
      return {
        ...real,
        fetchWhirlpool: async (address: string) => ({ address, tickSpacing: 8, feeRate: 400 + address.length, protocolFeeRate: 1300, liquidityRaw: 10n ** 15n, sqrtPriceX64: BigInt(Math.round(Math.sqrt(0.1) * 2 ** 64)), tickCurrentIndex: 0, tokenMintA: SOL, tokenMintB: USDC, tokenVaultA: "", tokenVaultB: "", decimalsA: 9, decimalsB: 6, slot: 1 }),
      };
    });
    // The liquidity profile needs RPC tick arrays: stub it with a profile whose L_eff is 20% above the one-tick L.
    vi.doMock("../src/lib/liquidity", async (orig) => {
      const real = await orig<typeof import("../src/lib/liquidity")>();
      const orcaMock = await import("../src/lib/orca");
      const mkLiq = async (p: { address: string }) => {
        const wp = await orcaMock.fetchWhirlpool(p.address);
        const Lnow = orcaMock.liquidityReal(wp.liquidityRaw, wp.decimalsA, wp.decimalsB);
        return { address: p.address, asOf: "2026-01-01T00:00:00.000Z", slot: 1, wp, status: "ok" as const, reason: null, Lnow, Leff: Lnow * 1.2, ratio: 1.2, flagged: false, misstatementPct: 20, threshold: 0.25, window: { fromSec: 0, toSec: 1, candles: 288, candlesUsed: 288, volumeQuote: 1, volumeUsedShare: 1 }, profile: { arraysRequested: 1, arraysExisting: 1, initializedTicks: 1, coverage: { lo: 0, hi: 1 }, truncated: false, spanTicks: null, spanMinL: null, spanMaxL: null, up: null, down: null }, candlesL: [] };
      };
      return { ...real, loadLiquidity: mkLiq, getLiquidity: mkLiq };
    });
    const { buildCompare } = await import("../src/lib/compare");
    const { POOLS } = await import("../src/lib/pools");
    const cfg = POOLS.find((p) => p.address === SELF)!;
    const out = await buildCompare(cfg, new Set(POOLS.map((p) => p.address)));
    expect(out.rows[0].isSelf).toBe(true);
    expect(out.siblings).toBe(5); // 7 candidates, capped at 5
    expect(out.rows).toHaveLength(6);
    expect(out.rows.filter((r) => !r.isSelf).every((r) => !r.curated)).toBe(true);
    expect(out.rows.some((r) => /Raydium|WrongPair|bad0/.test(r.address))).toBe(false);
    for (const r of out.rows) {
      expect(Number.isFinite(r.feeApr) && Number.isFinite(r.netApr) && Number.isFinite(r.lvrDrag)).toBe(true);
      expect(r.rangePct).toBeGreaterThan(9);
      expect(r.rangePct).toBeLessThan(11);
    }
    vi.doUnmock("../src/lib/coingecko");
    vi.doUnmock("../src/lib/orca");
    vi.doUnmock("../src/lib/liquidity");
  });
});
