import { describe, expect, it, vi } from "vitest";
import { getFixedTickArrayEncoder, getDynamicTickArrayEncoder } from "@orca-so/whirlpools-client";
import { getTickArrayStartTickIndex } from "@orca-so/whirlpools-core";
import {
  aggregateLeff,
  arrayStartIndex,
  buildProfile,
  candleLiquidity,
  isUnstable,
  levelAt,
  spanStats,
  TICK_ARRAY_SIZE,
  type InitTick,
  type TickArrayLite,
} from "../src/lib/tickProfile";
import { decodeTickArray, planArrays } from "../src/lib/liquidity";
import { breakevenVolumeQuotePerYear, yieldModel } from "../src/lib/lvr";
import { regimeYieldTable } from "../src/lib/regimeYield";
import type { Candle } from "../src/lib/coingecko";

// ---------- fixture: three positions on tick spacing 10 ----------
//   A: [-50, 50) ell 100    B: [0, 100) ell 40    C: [-100, 20) ell 10
// net: -100:+10  -50:+100  0:+40  20:-10  50:-100  100:-40
// L(k): k<-100: 0 | [-100,-50): 10 | [-50,0): 110 | [0,20): 150 | [20,50): 140 | [50,100): 40 | >=100: 0
const SPACING = 10;
const tk = (index: number, net: number): InitTick => ({ index, net: BigInt(net), gross: BigInt(Math.abs(net)) });
const NETS: [number, number][] = [[-100, 10], [-50, 100], [0, 40], [20, -10], [50, -100], [100, -40]];
function trueL(k: number): number {
  return NETS.filter(([t]) => t <= k).reduce((a, [, n]) => a + n, 0);
}
/** Group the fixture's ticks into real tick arrays (88 * spacing wide). */
function arraysFor(nets: [number, number][], spacing: number): TickArrayLite[] {
  const by = new Map<number, InitTick[]>();
  for (const [t, n] of nets) {
    const s = arrayStartIndex(t, spacing);
    (by.get(s) ?? by.set(s, []).get(s)!).push(tk(t, n));
  }
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([start, ticks]) => ({ start, ticks }));
}
const W = TICK_ARRAY_SIZE * SPACING; // 880
const cov = { lo: -W, hi: W - 1 };

describe("liquidity profile reconstruction", () => {
  const arrays = arraysFor(NETS, SPACING); // ticks -100..100 all fall into arrays starting at -880 and 0
  it("arrayStartIndex matches the Orca core library (incl. negatives)", () => {
    for (const sp of [1, 2, 4, 8, 64]) for (const t of [-500000, -12345, -88 * sp, -1, 0, 1, 87 * sp, 88 * sp, 99999, 443636]) expect(arrayStartIndex(t, sp)).toBe(getTickArrayStartTickIndex(t, sp));
  });

  it("walks liquidityNet outward from the current tick and reproduces the true L at every tick, whichever tick is current", () => {
    for (const cur of [-150, -100, -60, -50, -1, 0, 19, 20, 25, 49, 50, 99, 100, 300]) {
      const p = buildProfile({ tickCurrent: cur, Lnow: BigInt(trueL(cur)), arrays, coverage: cov });
      expect(p.ok).toBe(true);
      if (!p.ok) continue;
      expect(levelAt(p, cur)).toBe(BigInt(trueL(cur))); // self-check value
      for (let k = -300; k <= 300; k += 5) expect(levelAt(p, k)).toBe(BigInt(trueL(k)));
    }
  });

  it("sign convention: crossing a tick upward adds liquidityNet, downward subtracts it", () => {
    const p = buildProfile({ tickCurrent: 25, Lnow: 140n, arrays, coverage: cov });
    if (!p.ok) throw new Error(p.reason);
    expect(levelAt(p, 50)).toBe(140n - 100n); // up across tick 50 (net -100)
    expect(levelAt(p, 19)).toBe(140n - -10n); // down across tick 20 (net -10): L = 140 - (-10) = 150
    expect(levelAt(p, -51)).toBe(10n); // down across -50 (net +100) and 0 (net +40)
  });

  it("self-check passes on consistent data and fails (-> insufficient) on inconsistent data", () => {
    expect(buildProfile({ tickCurrent: 25, Lnow: 140n, arrays, coverage: cov }).ok).toBe(true);
    // account says 30 but the ticks imply >= 110 here: walking down would need negative liquidity below -100
    const bad = buildProfile({ tickCurrent: 25, Lnow: 30n, arrays, coverage: cov });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toMatch(/negative/);
    // corrupt tick: |net| > gross
    const corrupt = buildProfile({ tickCurrent: 25, Lnow: 140n, arrays: [{ start: 0, ticks: [{ index: 0, net: 50n, gross: 10n }] }], coverage: cov });
    expect(corrupt.ok).toBe(false);
    // duplicate arrays (same tick twice)
    const dup = buildProfile({ tickCurrent: 25, Lnow: 140n, arrays: [...arrays, arrays[0]], coverage: cov });
    expect(dup.ok).toBe(false);
    // negative account liquidity
    expect(buildProfile({ tickCurrent: 0, Lnow: -1n, arrays, coverage: cov }).ok).toBe(false);
  });

  it("uninitialized (missing) arrays hold no ticks: L is unchanged across them", () => {
    // ticks at -1000, 0, 200, 1000 on spacing 10 -> arrays start at -1760, 0, 880; the array at -880 (and the ones between) was never initialized
    const nets: [number, number][] = [[-1000, 7], [0, 5], [200, -5], [1000, -7]];
    const real = arraysFor(nets, SPACING);
    expect(real.map((a) => a.start)).toEqual([-1760, 0, 880]);
    const withHole: (TickArrayLite | null)[] = [real[0], null, real[1], real[2]]; // requested starts -1760, -880, 0, 880
    const p = buildProfile({ tickCurrent: 100, Lnow: 12n, arrays: withHole, coverage: { lo: -1760, hi: 880 + W - 1 } }); // L(100) = 7 + 5
    if (!p.ok) throw new Error(p.reason);
    expect(p.arraysExisting).toBe(3);
    expect(p.arraysRequested).toBe(4);
    for (const k of [-900, -600, -501, -499, -200, -1]) expect(levelAt(p, k)).toBe(7n); // flat across the missing array
    expect(levelAt(p, 100)).toBe(12n);
    expect(levelAt(p, 600)).toBe(7n); // after the -5 at tick 200
    expect(levelAt(p, 1000)).toBe(0n);
  });

  it("decodes fixed and dynamic on-chain tick-array layouts into initialized ticks", () => {
    const pool = "So11111111111111111111111111111111111111112";
    const start = 880;
    const fixedTicks = Array.from({ length: 88 }, (_, i) => ({ initialized: i === 3 || i === 10, liquidityNet: i === 3 ? 123n : i === 10 ? -123n : 0n, liquidityGross: i === 3 || i === 10 ? 123n : 0n, feeGrowthOutsideA: 0n, feeGrowthOutsideB: 0n, rewardGrowthsOutside: [0n, 0n, 0n] }));
    const fixed = new Uint8Array(getFixedTickArrayEncoder().encode({ startTickIndex: start, ticks: fixedTicks, whirlpool: pool as never }));
    const dTick = (net: bigint) => ({ __kind: "Initialized" as const, fields: [{ liquidityNet: net, liquidityGross: net < 0n ? -net : net, feeGrowthOutsideA: 0n, feeGrowthOutsideB: 0n, rewardGrowthsOutside: [0n, 0n, 0n] }] as const });
    const dynTicks = Array.from({ length: 88 }, (_, i) => (i === 3 ? dTick(123n) : i === 10 ? dTick(-123n) : { __kind: "Uninitialized" as const }));
    const dyn = new Uint8Array(getDynamicTickArrayEncoder().encode({ startTickIndex: start, whirlpool: pool as never, tickBitmap: (1n << 3n) | (1n << 10n), ticks: dynTicks as never }));
    for (const data of [fixed, dyn]) {
      const a = decodeTickArray(data, SPACING, pool);
      expect(a.start).toBe(start);
      expect(a.ticks.map((t) => [t.index, t.net])).toEqual([[start + 30, 123n], [start + 100, -123n]]);
    }
    expect(() => decodeTickArray(fixed, SPACING, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")).toThrow(/different pool/);
    expect(() => decodeTickArray(new Uint8Array(100), SPACING, pool)).toThrow(/not a Whirlpool tick array/);
  });

  it("plans a bounded set of arrays covering the traded span plus one array of margin", () => {
    const w = 88 * 4;
    const { starts, truncated } = planArrays(4, -100, 500, 200);
    expect(truncated).toBe(false);
    expect(starts[0]).toBe(arrayStartIndex(-100, 4) - w);
    expect(starts[starts.length - 1]).toBe(arrayStartIndex(500, 4) + w);
    const wide = planArrays(4, -1_000_000, 1_000_000, 0, 40);
    expect(wide.truncated).toBe(true);
    expect(wide.starts).toHaveLength(40);
    expect(wide.starts).toContain(arrayStartIndex(0, 4));
  });
});

describe("harmonic mean of L over a candle's traversed ticks (hand-computed)", () => {
  const p = (() => {
    const r = buildProfile({ tickCurrent: 25, Lnow: 140n, arrays: arraysFor(NETS, SPACING), coverage: cov });
    if (!r.ok) throw new Error(r.reason);
    return r;
  })();

  it("span [0, 29]: 20 ticks at L=150 and 10 ticks at L=140 -> 30 / (20/150 + 10/140) = 6300/43", () => {
    const s = spanStats(p, 0, 29);
    expect(s.hm).toBeCloseTo(6300 / 43, 10);
    expect(s.hm).toBeLessThan((20 * 150 + 10 * 140) / 30); // harmonic < arithmetic (146.51 < 146.67)
    expect(s.ticks).toBe(30);
    expect(s.min).toBe(140);
    expect(s.max).toBe(150);
  });

  it("zero-width candle uses L at that tick; ticks without liquidity are excluded from the mean", () => {
    expect(spanStats(p, 25, 25).hm).toBe(140);
    const z = spanStats(p, 90, 109); // 10 ticks at L=40, 10 ticks at L=0
    expect(z.zeroTicks).toBe(10);
    expect(z.hm).toBeCloseTo(40, 12);
    expect(Number.isNaN(spanStats(p, 200, 210).hm)).toBe(true); // no liquidity anywhere
  });

  it("volume-weighted aggregate: candles (v=1, L=150) and (v=3, L=140) -> 8400/59", () => {
    const tickOf = (price: number) => price - 1000; // prices are ticks + 1000 in this fixture
    const candles = [
      { t: 1, o: 1000, h: 1019, l: 1000, c: 1010, v: 1 }, // ticks 0..19 -> L=150
      { t: 2, o: 1020, h: 1049, l: 1020, c: 1030, v: 3 }, // ticks 20..49 -> L=140
    ];
    const cl = candleLiquidity(p, candles, tickOf);
    expect(cl.map((c) => c.L)).toEqual([150, 140]);
    const agg = aggregateLeff(cl);
    expect(agg.Leff).toBeCloseTo(8400 / 59, 10);
    expect(agg.volume).toBe(4);
    // fee per unit L identity: lpFee * sum(v / L_c) == lpFee * V / L_eff
    expect(agg.feeSumPerFee).toBeCloseTo(agg.volume / agg.Leff, 12);
  });

  it("a candle crossing a high-liquidity wall is weighted harmonically, not arithmetically", () => {
    // 1 tick at L=1000 and 1 tick at L=10: arithmetic mean 505, harmonic 19.8
    const q = buildProfile({ tickCurrent: 0, Lnow: 1000n, arrays: [{ start: 0, ticks: [{ index: 1, net: -990n, gross: 990n }, { index: 5, net: 0n, gross: 0n }, { index: 0, net: 1000n, gross: 1000n }] }], coverage: { lo: 0, hi: 879 } });
    if (!q.ok) throw new Error(q.reason);
    expect(spanStats(q, 0, 1).hm).toBeCloseTo(2 / (1 / 1000 + 1 / 10), 10);
  });
});

describe("range-width invariance with the effective-liquidity fee side", () => {
  const base = { P: 100, Lactive: 5e6, Lfee: 8e6, sigma: 0.8, feeRate: 0.0004, protocolFeeRate: 1300, volumeQuotePerYear: 5e8 };
  it("net sign and fee/LVR ratio do not change with range width; coverage == fee APR / LVR drag exactly", () => {
    const widths = [0.02, 0.05, 0.1, 0.25, 0.5, 0.99];
    const ys = widths.map((w) => yieldModel({ ...base, Pa: 100 * (1 - w), Pb: 100 * (1 + w) }));
    for (const y of ys) {
      expect(y.feeApr / y.lvrDrag).toBeCloseTo(ys[0].feeApr / ys[0].lvrDrag, 10);
      expect(Math.sign(y.netApr)).toBe(Math.sign(ys[0].netApr));
      expect(y.volumeCoverage).toBeCloseTo(y.feeApr / y.lvrDrag, 10);
    }
  });
  it("break-even volume = V * lvrPerL / feePerL and zeroes net yield; it uses L_eff, not the one-tick L", () => {
    const y = yieldModel({ ...base, Pa: 90, Pb: 110 });
    expect(y.breakevenVolumeQuotePerYear).toBeCloseTo(base.volumeQuotePerYear * (y.lvrQuotePerYearPerL / y.feeQuotePerYearPerL), 4);
    expect(yieldModel({ ...base, Pa: 90, Pb: 110, volumeQuotePerYear: y.breakevenVolumeQuotePerYear }).netApr).toBeCloseTo(0, 10);
    const oneTick = breakevenVolumeQuotePerYear({ ...base, Lfee: undefined });
    expect(y.breakevenVolumeQuotePerYear / oneTick).toBeCloseTo(8e6 / 5e6, 10);
  });
  it("Lfee omitted falls back to the one-tick L; Lfee = NaN gives NaN fee-side outputs but keeps the LVR drag", () => {
    const noLfee = yieldModel({ ...base, Lfee: undefined, Pa: 90, Pb: 110 });
    const asActive = yieldModel({ ...base, Lfee: base.Lactive, Pa: 90, Pb: 110 });
    expect(noLfee.feeApr).toBeCloseTo(asActive.feeApr, 12);
    const bad = yieldModel({ ...base, Lfee: NaN, Pa: 90, Pb: 110 });
    expect(Number.isNaN(bad.feeApr) && Number.isNaN(bad.netApr) && Number.isNaN(bad.volumeCoverage)).toBe(true);
    expect(bad.lvrDrag).toBeCloseTo(noLfee.lvrDrag, 12);
  });
});

describe("stability: effective L does not jitter when the price crosses ticks", () => {
  // Wide base liquidity 1000 with a narrow position (ell = 100, +-10%) whose edges sit inside the traded span.
  const nets: [number, number][] = [[-400, 1000], [100, -1000], [0, 100], [30, -100]];
  const arrays = arraysFor(nets, SPACING);
  const absL = (k: number) => nets.filter(([t]) => t <= k).reduce((a, [, n]) => a + n, 0);
  // Candles trade across ticks -20..50 (price = tick + 1000 in this fixture).
  const candles = Array.from({ length: 24 }, (_, i) => ({ t: i, o: 1000 + i, h: 1000 + 10 + i * 2, l: 1000 - 20 + i, c: 1000 + i, v: 100 + i }));
  const tickOf = (price: number) => price - 1000;
  const read = (cur: number) => {
    const p = buildProfile({ tickCurrent: cur, Lnow: BigInt(absL(cur)), arrays, coverage: { lo: -W, hi: W - 1 } });
    if (!p.ok) throw new Error(p.reason);
    return aggregateLeff(candleLiquidity(p, candles, tickOf)).Leff;
  };
  // The price oscillates across the narrow position's edges (ticks 0 and 30): successive reads see L_now = 1000, 1100, 1000, ...
  const reads = [-5, 5, -1, 29, 31, 0, 30, -10, 15, 40];
  const feeApr = (L: number) => yieldModel({ P: 100, Pa: 90, Pb: 110, Lactive: L, sigma: 0.8, feeRate: 0.0004, volumeQuotePerYear: 5e8 }).feeApr;

  it("L_now jitters by ~10% between reads while L_eff is identical, so fee APR from L_eff is stable and one-tick fee APR is not", () => {
    const Lnows = reads.map(absL);
    const Leffs = reads.map(read);
    const spread = (xs: number[]) => (Math.max(...xs) - Math.min(...xs)) / Math.min(...xs);
    expect(spread(Lnows)).toBeGreaterThan(0.09);
    expect(spread(Leffs)).toBeLessThan(1e-9);
    const feeOne = Lnows.map(feeApr);
    const feeEff = Leffs.map(feeApr);
    expect(spread(feeOne)).toBeGreaterThan(0.09);
    expect(spread(feeEff)).toBeLessThan(spread(feeOne) / 100);
    // sanity: L_eff lies between the profile's min and max over the traded span
    expect(Leffs[0]).toBeGreaterThanOrEqual(1000);
    expect(Leffs[0]).toBeLessThanOrEqual(1100);
  });

  it("flags instability only when |L_eff / L_now - 1| exceeds 25%", () => {
    expect(isUnstable(1100, 1000)).toBe(false);
    expect(isUnstable(1250, 1000)).toBe(false);
    expect(isUnstable(1251, 1000)).toBe(true);
    expect(isUnstable(740, 1000)).toBe(true);
    expect(isUnstable(NaN, 1000)).toBe(false);
  });
});

describe("regime table and sibling comparison use the effective L (with a marked fallback)", () => {
  // One synthetic week of 5m candles from Mon 2026-07-13 00:00 UTC, flat-ish price, 1000 quote volume per candle.
  const start = Date.UTC(2026, 6, 13) / 1000;
  const n = (7 * 86400) / 300;
  const candles: Candle[] = Array.from({ length: n }, (_, i) => {
    const c = 100 * Math.exp(0.001 * Math.sin(i / 7) * (1 + (i % 3)));
    return { t: start + i * 300, o: c, h: c, l: c, c, v: 1000 };
  });
  const win = { fromSec: start, toSec: start + 7 * 86400 };
  const p = { P: 100, Pa: 90, Pb: 110, L: 500, feeRate: 0.0004, protocolFeeRate: 1300, quoteUsd: 1 };
  // L_c = 200 on weekdays-market-hours candles and 400 elsewhere (stub)
  const liqOk = { status: "ok" as const, reason: null, candlesL: candles.map((c) => ({ t: c.t, v: c.v, L: new Date(c.t * 1000).getUTCHours() < 15 ? 200 : 400 })) };

  it("each regime row uses its own volume-weighted harmonic L, not the one-tick L", () => {
    const t = regimeYieldTable(candles, win, p, liqOk);
    const all = t.rows.find((r) => r.key === "all")!;
    expect(all.status).toBe("ok");
    expect(all.lSource).toBe("effective");
    const Ls = new Set(t.rows.filter((r) => r.status === "ok").map((r) => Math.round(r.Lfee)));
    expect([...Ls].every((x) => x !== 500)).toBe(true);
    expect(all.Lfee).toBeGreaterThan(200);
    expect(all.Lfee).toBeLessThan(400);
  });

  it("falls back to the one-tick L, marked, when the liquidity profile is unavailable", () => {
    const t = regimeYieldTable(candles, win, p, { status: "insufficient", reason: "insufficient liquidity data: x", candlesL: [] });
    for (const r of t.rows.filter((x) => x.status === "ok")) {
      expect(r.lSource).toBe("one-tick");
      expect(r.Lfee).toBe(500);
      expect(r.lNote).toMatch(/unavailable/);
    }
  });

  it("a sibling pool without enough tick data falls back to the one-tick L and is marked; the curated pool does not", async () => {
    vi.resetModules();
    const SOL = "So11111111111111111111111111111111111111112";
    const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const SELF = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";
    const SIB = "Sib1" + "x".repeat(36);
    const mk = (a: string, base: string, quote: string, tvl: number) => ({
      id: `solana_${a}`,
      attributes: { address: a, name: "SOL / USDC", base_token_price_usd: "100", quote_token_price_usd: "1", base_token_price_quote_token: "100", reserve_in_usd: String(tvl), volume_usd: { h24: "1000000" }, price_change_percentage: { h24: "1" }, pool_created_at: "2024-01-01T00:00:00Z" },
      relationships: { base_token: { data: { id: `solana_${base}` } }, quote_token: { data: { id: `solana_${quote}` } }, dex: { data: { id: "orca" } } },
    });
    const pools = [mk(SELF, SOL, USDC, 1e7), mk(SIB, SOL, USDC, 1e6)];
    const synthCandles = candles.slice(-2016).map((c) => ({ ...c, t: Math.floor(Date.now() / 1000 / 300) * 300 - (2016 - 1) * 300 + (c.t - candles[candles.length - 2016].t) }));
    vi.doMock("../src/lib/coingecko", () => ({ getTokenPools: async (_m: string, page: number) => ({ data: page === 1 ? pools : [] }), getPoolOhlcv: async () => synthCandles, getPool: async () => ({ data: pools[0] }) }));
    vi.doMock("../src/lib/orca", async (orig) => {
      const real = await orig<typeof import("../src/lib/orca")>();
      return { ...real, fetchWhirlpool: async (address: string) => ({ address, tickSpacing: 8, feeRate: 400, protocolFeeRate: 1300, liquidityRaw: 10n ** 15n, sqrtPriceX64: BigInt(Math.round(Math.sqrt(0.1) * 2 ** 64)), tickCurrentIndex: 0, tokenMintA: SOL, tokenMintB: USDC, tokenVaultA: "", tokenVaultB: "", decimalsA: 9, decimalsB: 6, slot: 1 }) };
    });
    vi.doMock("../src/lib/liquidity", async (orig) => {
      const real = await orig<typeof import("../src/lib/liquidity")>();
      const orcaMock = await import("../src/lib/orca");
      const mkLiq = async (q: { address: string }) => {
        const wp = await orcaMock.fetchWhirlpool(q.address);
        const Lnow = orcaMock.liquidityReal(wp.liquidityRaw, wp.decimalsA, wp.decimalsB);
        const ok = q.address === SELF;
        return { address: q.address, asOf: "2026-01-01T00:00:00.000Z", slot: 7, wp, status: ok ? ("ok" as const) : ("insufficient" as const), reason: ok ? null : "insufficient liquidity data: tick arrays missing", Lnow, Leff: ok ? Lnow * 2 : NaN, ratio: ok ? 2 : NaN, flagged: ok, misstatementPct: ok ? 100 : null, threshold: 0.25, window: { fromSec: 0, toSec: 1, candles: 0, candlesUsed: 0, volumeQuote: 0, volumeUsedShare: 0 }, profile: { arraysRequested: 0, arraysExisting: 0, initializedTicks: 0, coverage: { lo: 0, hi: 0 }, truncated: false, spanTicks: null, spanMinL: null, spanMaxL: null, up: null, down: null }, candlesL: [] };
      };
      return { ...real, loadLiquidity: mkLiq, getLiquidity: mkLiq };
    });
    const { buildCompare } = await import("../src/lib/compare");
    const { POOLS } = await import("../src/lib/pools");
    const cfg = POOLS.find((x) => x.address === SELF)!;
    const out = await buildCompare(cfg, new Set(POOLS.map((x) => x.address)));
    const self = out.rows.find((r) => r.isSelf)!;
    const sib = out.rows.find((r) => !r.isSelf)!;
    expect(self.lSource).toBe("effective");
    expect(self.effectiveL).toBeCloseTo(self.activeL * 2, 6);
    expect(self.lFlagged).toBe(true);
    expect(sib.lSource).toBe("one-tick");
    expect(sib.lNote).toMatch(/insufficient liquidity data/);
    expect(Number.isFinite(sib.feeApr)).toBe(true);
    // fee APR is proportional to 1 / L: same pool inputs, self uses 2x the L -> half the fee APR
    expect(sib.feeApr / self.feeApr).toBeCloseTo(2, 6);
    vi.doUnmock("../src/lib/coingecko");
    vi.doUnmock("../src/lib/orca");
    vi.doUnmock("../src/lib/liquidity");
  });
});
