import { describe, expect, it } from "vitest";
import { composition, divergenceBps, divergenceSeries, lvrRatePerYear, realizedSigma, replayDowntime, simulateDowntime, stressPlan, yieldModel, SECONDS_PER_YEAR } from "../src/lib/lvr";
import { simulateLvrVsFormula } from "../src/lib/lvrSim";
import { usRegime } from "../src/lib/regime";
import { alignTick, base58, decodeWhirlpool, liquidityReal, priceFromSqrtX64, priceFromTick, tickFromPrice, WHIRLPOOL_ACCOUNT_SIZE } from "../src/lib/orca";

const candle = (t: number, c: number) => ({ t, o: c, h: c, l: c, c, v: 1 });

describe("LVR formula", () => {
  it("rate = sigma^2 * L * sqrt(P) / 4", () => {
    expect(lvrRatePerYear(0.5, 100, 4)).toBeCloseTo((0.25 * 100 * 2) / 4, 12);
  });
  it("numeric LVR matches the formula within 5% (in range)", () => {
    const r = simulateLvrVsFormula({ P0: 100, Pa: 50, Pb: 200, L: 1000, sigma: 0.8, years: 1 / 52, steps: 1008, paths: 200 });
    expect(Math.abs(r.ratio - 1)).toBeLessThan(0.05);
  });
});

describe("range flip", () => {
  it("is 100% base below range and 100% quote above range", () => {
    const below = composition(10, 80, 90, 110);
    const above = composition(10, 120, 90, 110);
    expect(below.quote).toBe(0);
    expect(below.base).toBeGreaterThan(0);
    expect(above.base).toBe(0);
    expect(above.quote).toBeGreaterThan(0);
  });
  it("yields exactly 0 fees and 0 LVR out of range", () => {
    const y = yieldModel({ P: 120, Pa: 90, Pb: 110, Lactive: 1e5, sigma: 1, feeRate: 0.003, volumeQuotePerYear: 1e9 });
    expect([y.feeApr, y.lvrDrag, y.netApr, y.inRange]).toEqual([0, 0, 0, false]);
  });
  it("net yield = fee APR - LVR drag and break-even sigma zeroes it", () => {
    const base = { P: 100, Pa: 90, Pb: 110, Lactive: 1e6, sigma: 0.8, feeRate: 0.0004, protocolFeeRate: 1300, volumeQuotePerYear: 5e8 };
    const y = yieldModel(base);
    expect(y.netApr).toBeCloseTo(y.feeApr - y.lvrDrag, 12);
    expect(yieldModel({ ...base, sigma: y.breakevenSigma }).netApr).toBeCloseTo(0, 10);
  });
  it("stress planner flips composition on shocks", () => {
    const rows = stressPlan({ P: 100, Pa: 90, Pb: 110, Lactive: 1e6, sigma: 0.8, feeRate: 0.0004, volumeQuotePerYear: 5e8 }, 7);
    const down = rows.find((r) => r.label === "Price −25%")!;
    const up = rows.find((r) => r.label === "Price +25%")!;
    expect(down.state).toBe("below-range");
    expect(down.baseShare).toBe(1);
    expect(up.state).toBe("above-range");
    expect(up.baseShare).toBe(0);
    expect(down.netApr).toBe(0);
  });
});

describe("volatility", () => {
  it("annualizes using real elapsed time and does not fill gaps", () => {
    // one 5m step and one 15m step with the same log-return magnitude r
    const r = 0.01;
    const c = [candle(0, 100), candle(300, 100 * Math.exp(r)), candle(1200, 100)];
    const v = realizedSigma(c);
    const expected = Math.sqrt(((r * r + r * r) / 1200) * SECONDS_PER_YEAR);
    expect(v.sigma).toBeCloseTo(expected, 10);
    expect(v.returns).toBe(2);
  });
  it("returns NaN with fewer than 2 candles", () => {
    expect(realizedSigma([candle(0, 1)]).sigma).toBeNaN();
  });
});

describe("downtime simulation", () => {
  it("is deterministic for a seed and ~0 for a very wide range", () => {
    const a = simulateDowntime(100, 1, 1e4, 0.5, 7, 200, 3);
    const b = simulateDowntime(100, 1, 1e4, 0.5, 7, 200, 3);
    expect(a).toEqual(b);
    expect(a.outOfRangeFraction).toBe(0);
  });
  it("grows with sigma", () => {
    const lowVol = simulateDowntime(100, 95, 105, 0.2, 7, 300, 5).outOfRangeFraction;
    const hiVol = simulateDowntime(100, 95, 105, 2, 7, 300, 5).outOfRangeFraction;
    expect(hiVol).toBeGreaterThan(lowVol);
  });
  it("replay counts time outside range from recorded candles", () => {
    const c = [candle(0, 100), candle(1000, 100), candle(2000, 150), candle(3000, 150), candle(4000, 150)];
    const r = replayDowntime(c, 0.9, 1.1, 2000, 1000);
    expect(r.windows).toBeGreaterThan(0);
    expect(r.outOfRangeFraction).toBeGreaterThan(0);
    expect(r.outOfRangeFraction).toBeLessThan(1);
  });
});

describe("divergence", () => {
  it("computes bps and aligns by nearest timestamp", () => {
    expect(divergenceBps(101, 100)).toBeCloseTo(100, 8);
    const s = divergenceSeries([candle(60, 101)], [[0, 50], [60_000, 100], [120_000, 200]], 30_000);
    expect(s).toHaveLength(1);
    expect(s[0].bps).toBeCloseTo(100, 8);
    expect(divergenceSeries([candle(60, 101)], [[600_000, 100]], 30_000)).toHaveLength(0);
  });
});

describe("US regime", () => {
  it("splits by ET session and weekend (DST aware)", () => {
    expect(usRegime(Date.UTC(2026, 6, 15, 14, 0))).toBe("us-market-hours"); // Wed 10:00 EDT
    expect(usRegime(Date.UTC(2026, 6, 15, 13, 0))).toBe("off-hours"); // Wed 09:00 EDT
    expect(usRegime(Date.UTC(2026, 0, 14, 14, 45))).toBe("us-market-hours"); // Wed 09:45 EST
    expect(usRegime(Date.UTC(2026, 0, 14, 14, 0))).toBe("off-hours"); // Wed 09:00 EST
    expect(usRegime(Date.UTC(2026, 6, 18, 15, 0))).toBe("weekend"); // Sat
  });
});

describe("Orca decoding and math", () => {
  it("decodes a synthetic Whirlpool account", () => {
    const buf = new Uint8Array(WHIRLPOOL_ACCOUNT_SIZE);
    const dv = new DataView(buf.buffer);
    dv.setUint16(41, 64, true);
    dv.setUint16(45, 3000, true);
    dv.setUint16(47, 1300, true);
    dv.setBigUint64(49, 123456789n, true);
    dv.setBigUint64(65 + 8, 1n, true); // sqrtPrice = 2^64 => P_raw = 1
    dv.setInt32(81, -5, true);
    buf.fill(0, 101, 133);
    buf[101] = 1;
    const w = decodeWhirlpool("x", buf, 9, 6);
    expect(w.tickSpacing).toBe(64);
    expect(w.feeRate).toBe(3000);
    expect(w.protocolFeeRate).toBe(1300);
    expect(w.liquidityRaw).toBe(123456789n);
    expect(w.tickCurrentIndex).toBe(-5);
    expect(priceFromSqrtX64(w.sqrtPriceX64, 9, 6)).toBeCloseTo(1000, 8);
    expect(w.tokenMintA).toBe(base58(buf.subarray(101, 133)));
  });
  it("base58 encodes leading zeros and known vectors", () => {
    expect(base58(new Uint8Array(32))).toBe("1".repeat(32));
    expect(base58(new Uint8Array([0, 0, 1]))).toBe("112");
  });
  it("tick/price round trip and alignment", () => {
    const t = tickFromPrice(60, 9, 6);
    expect(priceFromTick(Math.round(t), 9, 6)).toBeCloseTo(60, 1);
    expect(alignTick(-28126, 4, "down")).toBe(-28128);
    expect(alignTick(-28126, 4, "up")).toBe(-28124);
  });
  it("converts raw L to real units", () => {
    expect(liquidityReal(10n ** 12n, 9, 6)).toBeCloseTo(10 ** 12 / 10 ** 7.5, 2);
  });
});
