import { describe, expect, it } from "vitest";
import {
  computeFeeCheck,
  deltaU128,
  feeGrowthToRealPerL,
  MIN_WINDOW_SEC,
  modeledFeePerL,
  priceCg,
  Q64_BIG,
  realizedFeePerL,
  selectWindow,
  U128,
  type FgSample,
} from "../src/lib/feeGrowth";
import type { Candle } from "../src/lib/coingecko";

const Q = Number(Q64_BIG);
const T0 = Date.UTC(2026, 11, 10, 12, 0, 0); // a 5-minute boundary
const smp = (tMs: number, slot: number, fa: bigint, fb: bigint, sp: bigint = Q64_BIG): FgSample => ({ t: tMs, slot, fa: fa.toString(), fb: fb.toString(), L: "1000", sp: sp.toString() });
const candle = (t: number, v: number): Candle => ({ t, o: 1, h: 1, l: 1, c: 1, v });

describe("fee growth: wraparound and units", () => {
  it("delta is taken modulo 2^128", () => {
    expect(deltaU128(10n, 4n)).toBe(6n);
    expect(deltaU128(5n, U128 - 3n)).toBe(8n); // the counter wrapped
    expect(deltaU128(7n, 7n)).toBe(0n);
  });

  it("Q64.64 to real units: hand-computed example (TSLAx-like, A = base 8 decimals, B = quote 6 decimals)", () => {
    // 3 raw A-units per raw L (3 * 2^64 in Q64.64): per unit of REAL L, real A = 3 * 10^((6-8)/2) = 0.3
    expect(feeGrowthToRealPerL(3n * Q64_BIG, 8, 6)).toBeCloseTo(0.3, 12);
    // 5 raw B-units per raw L: real B = 5 * 10^((8-6)/2) = 50
    expect(feeGrowthToRealPerL(5n * Q64_BIG, 6, 8)).toBeCloseTo(50, 9);
  });

  it("quote value, not flipped: quote = feeA * P + feeB, P = quote per base", () => {
    // sqrtPrice = 2^64, decA 8, decB 6: P_orca = 1 * 10^(8-6) = 100 quote per base
    const o = { decA: 8, decB: 6, flipped: false };
    expect(priceCg(Q, o)).toBeCloseTo(100, 9);
    const s = [smp(T0, 1, 0n, 0n), smp(T0 + 3600_000, 2, 3n * Q64_BIG, 5n * Q64_BIG)];
    const r = realizedFeePerL(s, T0, T0 + 3600_000, o)!;
    expect(r.legA).toBeCloseTo(0.3 * 100, 9); // 3 raw A per raw L = 0.3 real A, worth 30 quote
    expect(r.legB).toBeCloseTo(50, 9);
    expect(r.quotePerL).toBeCloseTo(80, 9);
  });

  it("quote value, flipped (Orca A is the quote token): quote = feeA + feeB * P", () => {
    // decA 6 (quote, USDC), decB 8 (base). sqrtPrice 2^64 -> P_orca (B per A) = 10^(6-8) = 0.01 -> P_cg = 100 quote per base
    const o = { decA: 6, decB: 8, flipped: true };
    expect(priceCg(Q, o)).toBeCloseTo(100, 9);
    const s = [smp(T0, 1, 0n, 0n), smp(T0 + 3600_000, 2, 2n * Q64_BIG, 3n * Q64_BIG)];
    const r = realizedFeePerL(s, T0, T0 + 3600_000, o)!;
    // feeA real = 2 * 10^((8-6)/2) = 20 quote; feeB real = 3 * 10^((6-8)/2) = 0.3 base = 30 quote
    expect(r.quotePerL).toBeCloseTo(50, 9);
  });

  it("sums across a u128 wrap inside the window", () => {
    const o = { decA: 8, decB: 6, flipped: false };
    const near = U128 - Q64_BIG; // 1 unit below the wrap
    const s = [smp(T0, 1, near, 0n), smp(T0 + 1800_000, 2, 1n * Q64_BIG, 0n), smp(T0 + 3600_000, 3, 2n * Q64_BIG + 1n * Q64_BIG, 0n)];
    // growth: near -> 2^128 wraps to 0 -> +1 (that is 2 units to reach 1*Q64 after the wrap), then +2 more = 4 units of raw A per raw L in total
    const r = realizedFeePerL(s, T0, T0 + 3600_000, o)!;
    expect(r.legA / 100).toBeCloseTo(4 * 0.1, 9);
  });

  it("interpolates the window ends between samples", () => {
    const o = { decA: 8, decB: 6, flipped: false };
    const s = [smp(T0, 1, 0n, 0n), smp(T0 + 600_000, 2, 10n * Q64_BIG, 0n)]; // 10 raw units in 10 minutes, steady
    const r = realizedFeePerL(s, T0 + 150_000, T0 + 450_000, o)!; // the middle 5 minutes
    expect(r.legA / 100).toBeCloseTo(5 * 0.1, 9);
  });

  it("each segment is valued at its own mid price", () => {
    const o = { decA: 8, decB: 6, flipped: false };
    const sp2 = BigInt(Math.round(Math.SQRT2 * Q)); // P = 200
    const s = [smp(T0, 1, 0n, 0n, Q64_BIG), smp(T0 + 600_000, 2, 1n * Q64_BIG, 0n, sp2), smp(T0 + 1200_000, 3, 2n * Q64_BIG, 0n, sp2)];
    const r = realizedFeePerL(s, T0, T0 + 1200_000, o)!;
    // segment 1 mid price (100+200)/2 = 150, segment 2 at 200; each raw unit = 0.1 real A
    expect(r.quotePerL).toBeCloseTo(0.1 * 150 + 0.1 * 200, 6);
  });
});

describe("fee check window", () => {
  const steady = (minutes: number, stepMin = 1, startMs = T0) => {
    const out: FgSample[] = [];
    for (let m = 0; m <= minutes; m += stepMin) out.push(smp(startMs + m * 60_000, 100 + m, BigInt(m) * (Q64_BIG / 100n), BigInt(m) * Q64_BIG));
    return out;
  };

  it("reports 'window too short' with the minutes so far when under 10 minutes", () => {
    const s = steady(6);
    const w = selectWindow(s, T0 + 6 * 60_000, null);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.reason).toBe("window too short, 6 minutes so far");
  });

  it("needs two samples and a fresh newest sample", () => {
    expect(selectWindow([], T0, null).ok).toBe(false);
    expect(selectWindow([smp(T0, 1, 0n, 0n)], T0, null).ok).toBe(false);
    const old = steady(60);
    const w = selectWindow(old, T0 + 60 * 60_000 + 40 * 60_000, null);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.reason).toMatch(/sampler not running/);
  });

  it("aligns both ends to 5-minute candle boundaries and drops the still-forming last candle", () => {
    const s = steady(60, 1, T0 + 2 * 60_000); // first sample at 12:02
    const last = s[s.length - 1].t; // 13:02
    const lastCandle = (T0 + 3600_000) / 1000; // newest candle opens 13:00 (maybe still forming): exclude it
    const w = selectWindow(s, last + 30_000, lastCandle);
    expect(w.ok).toBe(true);
    if (w.ok) {
      expect(w.fromSec).toBe((T0 + 5 * 60_000) / 1000); // 12:02 rounded up to 12:05
      expect(w.toSec).toBe(lastCandle);
      expect(w.lengthSec % 300).toBe(0);
    }
  });

  it("caps the window at 24h", () => {
    const s = steady(30 * 60, 5);
    const w = selectWindow(s, s[s.length - 1].t + 1000, null);
    expect(w.ok && w.lengthSec).toBe(24 * 3600);
  });

  it("a 6h window is sufficient, a 5h59m window is computed but flagged", () => {
    const c5: Candle[] = [];
    for (let t = T0 / 1000; t < T0 / 1000 + 8 * 3600; t += 300) c5.push(candle(t, 1000));
    const o = { decA: 8, decB: 6, flipped: false };
    const mk = (min: number) => computeFeeCheck({ samples: steady(min), nowMs: T0 + min * 60_000 + 1000, c5: c5.concat(candle(T0 / 1000 + 8 * 3600, 1)), Leff: 1000, lpFeeBase: 0.0002, orient: o });
    const long = mk(6 * 60 + 2);
    expect(long.status).toBe("ok");
    expect(long.sufficient).toBe(true);
    expect(long.window!.lengthSec).toBeGreaterThanOrEqual(MIN_WINDOW_SEC);
    const short = mk(5 * 60 + 40);
    expect(short.status).toBe("short");
    expect(short.sufficient).toBe(false);
    expect(short.ratio).not.toBeNull(); // computed, just not trusted
    expect(short.reason).toMatch(/^window too short, \d+ minutes so far/);
    const tiny = mk(8);
    expect(tiny.status).toBe("unavailable");
    expect(tiny.reason).toBe("window too short, 8 minutes so far");
    expect(tiny.realized).toBeNull();
  });

  it("ratio = realized / modeled, hand-computed", () => {
    // 125 minutes of samples (12:00 -> 14:05), 1 raw B-unit per raw L per minute and no A fees: real B = 10^((8-6)/2) = 10 per minute -> 1250 over the window.
    // Modeled: 25 candles (12:00..14:00) of 12,500,000 each = 312,500,000 volume; lpFee 0.0002 * 312,500,000 / L_eff 100 = 625. Ratio = 1250 / 625 = 2.
    const o = { decA: 8, decB: 6, flipped: false };
    const s: FgSample[] = [];
    for (let m = 0; m <= 125; m++) s.push(smp(T0 + m * 60_000, 1 + m, 0n, BigInt(m) * Q64_BIG));
    const c5: Candle[] = [];
    for (let t = T0 / 1000; t <= T0 / 1000 + 130 * 60; t += 300) c5.push(candle(t, 12_500_000));
    const c = computeFeeCheck({ samples: s, nowMs: T0 + 125 * 60_000 + 500, c5, Leff: 100, lpFeeBase: 0.0002, orient: o });
    expect(c.window!.fromSec).toBe(T0 / 1000);
    expect(c.window!.lengthSec).toBe(7500);
    expect(c.realized!.quotePerL).toBeCloseTo(1250, 6);
    expect(c.modeled!.volumeQuote).toBe(312_500_000);
    expect(c.modeled!.quotePerL).toBeCloseTo(625, 6);
    expect(c.ratio).toBeCloseTo(2, 9);
    expect(c.sufficient).toBe(false); // 125 min < 6h: computed but flagged
    expect(c.status).toBe("short");
  });

  it("a quiet pool's window runs to the completeness horizon, not to its (old) newest candle", () => {
    const o = { decA: 8, decB: 6, flipped: false };
    const s: FgSample[] = [];
    for (let m = 0; m <= 60; m++) s.push(smp(T0 + m * 60_000, 1 + m, 0n, BigInt(m) * Q64_BIG));
    const c5 = [candle(T0 / 1000 + 600, 5), candle(T0 / 1000 + 1200, 5)]; // last trade 40 minutes before the newest sample
    const base = { samples: s, nowMs: T0 + 60 * 60_000 + 500, c5, Leff: 100, lpFeeBase: 0.0002, orient: o };
    expect(computeFeeCheck(base).window?.toSec ?? 0).toBeLessThanOrEqual(T0 / 1000 + 1200); // default: trimmed at the newest candle
    const horizon = T0 / 1000 + 60 * 60; // candles fetched at ~13:02 are complete up to 13:00
    const c = computeFeeCheck({ ...base, completeBeforeSec: horizon });
    expect(c.window!.toSec).toBe(horizon);
    expect(c.window!.lengthSec).toBe(3600);
    expect(c.modeled!.volumeQuote).toBe(10); // the empty candles after the last trade are zero volume
  });

  it("modeledFeePerL uses candles opened inside [from, to)", () => {
    const c5 = [candle(1000, 10), candle(1300, 20), candle(1600, 40), candle(1900, 80)];
    const m = modeledFeePerL(c5, 1300, 1900, 0.001, 5);
    expect(m.volumeQuote).toBe(60);
    expect(m.candles).toBe(2);
    expect(m.quotePerL).toBeCloseTo((0.001 * 60) / 5, 12);
  });
});
