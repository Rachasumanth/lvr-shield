import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adaptiveFeeNext, adaptiveFeeRateFromOracle, decodeOracleAccount, decodeWhirlpool, FEE_RATE_HARD_LIMIT, type OracleState } from "../src/lib/orca";
import { fetchOrcaStats, LOWER_BOUND_LABEL, ORCA_SOURCE_LABEL, parseOrcaStats, resolveEffectiveFee } from "../src/lib/adaptiveFee";
import { FEE_MULT_MAX, type FeeCheck } from "../src/lib/feeGrowth";
import { breakevenVolumeQuotePerYear, valuePerL, yieldModel } from "../src/lib/lvr";

type Fixture = { slot: number; accounts: { address: string; kind: "whirlpool" | "oracle"; pool: string; owner: string | null; dataBase64: string | null }[] };
const fx = JSON.parse(readFileSync(new URL("./fixtures/whirlpool-accounts.json", import.meta.url), "utf8")) as Fixture;
const account = (kind: "whirlpool" | "oracle", pool: string) => {
  const a = fx.accounts.find((x) => x.kind === kind && x.pool === pool)!;
  return { address: a.address, data: a.dataBase64 ? new Uint8Array(Buffer.from(a.dataBase64, "base64")) : null };
};
const orcaFx = JSON.parse(readFileSync(new URL("./fixtures/orca-pool-tslax.json", import.meta.url), "utf8"));

describe("adaptive pool detection from real account bytes (tests/fixtures/whirlpool-accounts.json)", () => {
  it("static SOL/USDC: fee_tier_index_seed = tick spacing, not adaptive, no Oracle account", () => {
    const { address, data } = account("whirlpool", "SOL / USDC");
    const w = decodeWhirlpool(address, data!, 9, 6, fx.slot);
    expect(w.tickSpacing).toBe(4);
    expect(w.feeTierIndexSeed).toBe(4);
    expect(w.adaptive).toBe(false);
    expect(w.feeRate).toBe(400);
    expect(w.baseFeeRate).toBe(400);
    expect(account("oracle", "SOL / USDC").data).toBeNull();
  });

  it.each([
    ["NVDAx / USDC", 2, 1027, 200],
    ["TSLAx / USDC", 2, 1027, 200],
    ["SPCXx / USDC", 8, 1029, 500],
  ])("adaptive %s: seed != tick spacing (index >= 1024), base fee from feeRate", (name, spacing, seed, fee) => {
    const { address, data } = account("whirlpool", name);
    const w = decodeWhirlpool(address, data!, 8, 6, fx.slot);
    expect(w.tickSpacing).toBe(spacing);
    expect(w.feeTierIndexSeed).toBe(seed);
    expect(w.feeTierIndexSeed).toBeGreaterThanOrEqual(1024); // adaptive fee-tier indexes start at 1024; it is NOT 1024 + tick spacing (2 -> 1027, 8 -> 1029)
    expect(w.adaptive).toBe(true);
    expect(w.baseFeeRate).toBe(fee);
    // the adaptive pool has an Oracle account; the static one does not
    expect(account("oracle", name).data).not.toBeNull();
  });

  it("fee-growth counters and liquidity decode to plausible u128 values", () => {
    const { address, data } = account("whirlpool", "SOL / USDC");
    const w = decodeWhirlpool(address, data!, 9, 6, fx.slot);
    expect(w.feeGrowthGlobalA).toBeGreaterThan(10n ** 15n);
    expect(w.feeGrowthGlobalB).toBeGreaterThan(10n ** 15n);
    expect(w.liquidityRaw).toBeGreaterThan(0n);
    // the same bytes read at the layout offsets by hand
    const dv = new DataView(data!.buffer, data!.byteOffset, data!.byteLength);
    expect((dv.getBigUint64(165 + 8, true) << 64n) | dv.getBigUint64(165, true)).toBe(w.feeGrowthGlobalA);
    expect((dv.getBigUint64(245 + 8, true) << 64n) | dv.getBigUint64(245, true)).toBe(w.feeGrowthGlobalB);
  });
});

describe("Oracle adaptive fee component", () => {
  const base: OracleState = { address: "x", controlFactor: 80_000, maxVolatilityAccumulator: 880_000, tickGroupSize: 2, filterPeriod: 30, decayPeriod: 600, reductionFactor: 5000, volatilityAccumulator: 88_576, volatilityReference: 0, tickGroupIndexReference: 100, lastReferenceUpdateTimestamp: 1_000_000, lastMajorSwapTimestamp: 1_000_000 };

  it("formula, hand-computed: 80,000 × (88,576 × 2)² ÷ (10^5 × 10^8) = 251.06 -> ceil 252 (2.52 bp, the judge's ~+2.5 bp for NVDAx)", () => {
    expect(adaptiveFeeRateFromOracle(base)).toBe(252);
  });
  it("the maximum accumulator gives the pool's max rate (24,781 = 2.48%) and is capped at the hard limit", () => {
    expect(adaptiveFeeRateFromOracle({ ...base, volatilityAccumulator: 880_000 })).toBe(24_781);
    expect(adaptiveFeeRateFromOracle({ ...base, controlFactor: 99_999, tickGroupSize: 4, volatilityAccumulator: 880_000 })).toBe(FEE_RATE_HARD_LIMIT); // uncapped it would be ~123,900
  });
  it("next-swap fee follows Orca's reference update: high-frequency keeps, decay halves, reset and expiry zero", () => {
    const t = 1_000_000;
    const hf = adaptiveFeeNext({ ...base, volatilityReference: 20_000 }, 200, t + 10); // swap 10 s after the last update (< 30 s filter)
    expect(hf.branch).toBe("high-frequency");
    expect(hf.accumulator).toBe(20_000); // reference untouched; same tick group as the reference (200 / 2 = 100), so no extra term
    const decay = adaptiveFeeNext({ ...base, volatilityReference: 20_000 }, 200, t + 60); // 30 <= 60 s < 600 s
    expect(decay.branch).toBe("decay");
    expect(decay.reference).toBe(44_288); // 88,576 × 5000 / 10,000
    expect(decay.accumulator).toBe(44_288);
    const moved = adaptiveFeeNext({ ...base, volatilityReference: 20_000 }, 210, t + 10); // high-frequency, tick group 105 vs reference group 100 -> +5 × 10,000
    expect(moved.accumulator).toBe(20_000 + 50_000);
    expect(adaptiveFeeNext(base, 210, t + 60).accumulator).toBe(44_288); // after a decay the reference group is re-anchored to the current one: no distance term
    expect(adaptiveFeeNext({ ...base, volatilityAccumulator: 2_000_000 }, 200, t + 10).accumulator).toBe(0 + 0); // reference 0, same group
    expect(adaptiveFeeNext(base, 200, t + 700).branch).toBe("reset");
    expect(adaptiveFeeNext(base, 200, t + 700).accumulator).toBe(0);
    expect(adaptiveFeeNext(base, 200, t + 4000).branch).toBe("reference-expired");
  });
  it("decodes a real Oracle account (NVDAx) and its constants match the review (control 80,000, max accumulator 880,000, tick group 2)", () => {
    const { address, data } = account("oracle", "NVDAx / USDC");
    const o = decodeOracleAccount(address, data!);
    expect(o.controlFactor).toBe(80_000);
    expect(o.maxVolatilityAccumulator).toBe(880_000);
    expect(o.tickGroupSize).toBe(2);
    expect(o.filterPeriod).toBe(30);
    expect(o.decayPeriod).toBe(600);
    expect(o.volatilityAccumulator).toBeLessThanOrEqual(o.maxVolatilityAccumulator);
    expect(adaptiveFeeRateFromOracle(o)).toBeGreaterThanOrEqual(0);
  });
});

const okCheck = (ratio: number, lengthSec = 8 * 3600): FeeCheck => ({
  status: "ok", reason: null, sufficient: true, minWindowMin: 360,
  window: { fromSec: 0, toSec: lengthSec, lengthSec, samples: 400, maxGapSec: 60, firstSlot: 1, lastSlot: 2 },
  samplesStored: 400, realized: { quotePerL: ratio, quotePerLPerYear: ratio, legBaseShare: 0.5 }, modeled: { quotePerL: 1, quotePerLPerYear: 1, volumeQuote: 1, candles: 1, lpFeeBase: 0.0002, Leff: 1 }, ratio,
});
const shortCheck: FeeCheck = { ...okCheck(3, 1800), status: "short", sufficient: false, reason: "window too short, 30 minutes so far (need 6h)" };
const orcaOk = (eff: number) => ({ address: "a", fetchedAt: "", adaptiveFeeEnabled: true, fees24h: eff * 1000, volume24h: 1000, effective24h: eff, effective7d: null });
const BASE = 0.0002;

describe("effective fee: clamp and fallback chain", () => {
  it("static pool keeps the base fee whatever the check says", () => {
    const f = resolveEffectiveFee({ adaptive: false, baseFeeRate: BASE, check: okCheck(1.3), orca: orcaOk(0.0006) });
    expect(f.source).toBe("static");
    expect(f.effectiveFeeRate).toBe(BASE);
    expect(f.lowerBound).toBe(false);
  });
  it("adaptive + window >= 6h: base × measured ratio", () => {
    const f = resolveEffectiveFee({ adaptive: true, baseFeeRate: BASE, check: okCheck(2.115), orca: orcaOk(0.0003) });
    expect(f.source).toBe("onchain-window");
    expect(f.effectiveFeeRate).toBeCloseTo(BASE * 2.115, 12);
    expect(f.clamp).toBeNull();
    expect(f.windowMin).toBe(480);
    expect(f.orca24h).toBe(0.0003); // shown as a cross-check
  });
  it("clamps the multiplier to [1, 6] and flags it", () => {
    const hi = resolveEffectiveFee({ adaptive: true, baseFeeRate: BASE, check: okCheck(9), orca: null });
    expect(hi.multiplier).toBe(FEE_MULT_MAX);
    expect(hi.clamp).toBe("high");
    expect(hi.rawMultiplier).toBe(9);
    expect(hi.effectiveFeeRate).toBeCloseTo(BASE * 6, 12);
    const lo = resolveEffectiveFee({ adaptive: true, baseFeeRate: BASE, check: okCheck(0.8), orca: null });
    expect(lo.multiplier).toBe(1);
    expect(lo.clamp).toBe("low");
    expect(lo.effectiveFeeRate).toBe(BASE);
    expect(lo.note).toMatch(/clamp/);
  });
  it("window under 6h falls back to Orca 24h fees/volume with its source label", () => {
    const f = resolveEffectiveFee({ adaptive: true, baseFeeRate: BASE, check: shortCheck, orca: parseOrcaStats("a", orcaFx) });
    expect(f.source).toBe("orca-24h");
    expect(f.sourceLabel).toBe(ORCA_SOURCE_LABEL);
    expect(f.effectiveFeeRate).toBeCloseTo(189.86977259376769989617 / 635449.417065665, 10); // 2.988 bp
    expect(f.multiplier).toBeCloseTo(1.494, 3);
    expect(f.lowerBound).toBe(false);
  });
  it("no window and no Orca data: base fee with the lower-bound flag", () => {
    const f = resolveEffectiveFee({ adaptive: true, baseFeeRate: BASE, check: null, orca: null });
    expect(f.source).toBe("base-lower-bound");
    expect(f.sourceLabel).toBe(LOWER_BOUND_LABEL);
    expect(f.lowerBound).toBe(true);
    expect(f.effectiveFeeRate).toBe(BASE);
    const g = resolveEffectiveFee({ adaptive: true, baseFeeRate: BASE, check: shortCheck, orca: { ...orcaOk(0), effective24h: null } });
    expect(g.lowerBound).toBe(true);
  });
  it("an Orca figure outside [1, 6]× the base is clamped too", () => {
    const f = resolveEffectiveFee({ adaptive: true, baseFeeRate: BASE, check: null, orca: orcaOk(BASE * 20) });
    expect(f.clamp).toBe("high");
    expect(f.effectiveFeeRate).toBeCloseTo(BASE * 6, 12);
  });
});

describe("Orca public stats fetch (mocked)", () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    (globalThis as unknown as { __lvrState?: unknown }).__lvrState = undefined; // fresh caches
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
  });

  it("parses fees/volume into the 24h and 7d effective fee and the adaptive flag", () => {
    const s = parseOrcaStats("9p7a", orcaFx)!;
    expect(s.adaptiveFeeEnabled).toBe(true);
    expect(s.effective24h).toBeCloseTo(0.0002988, 6);
    expect(s.effective7d).toBeCloseTo(1411.74173746444554274413 / 2868915.3897946, 10);
    expect(parseOrcaStats("x", { nope: 1 })).toBeNull();
  });

  it("caches a success for 10 minutes", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(orcaFx), { status: 200 }));
    globalThis.fetch = f as unknown as typeof fetch;
    const a = await fetchOrcaStats("poolA");
    const b = await fetchOrcaStats("poolA");
    expect(a?.effective24h).toBeCloseTo(0.0002988, 6);
    expect(b).toBe(a);
    expect(f).toHaveBeenCalledTimes(1);
    expect(String((f.mock.calls[0] as unknown[])[0])).toBe("https://api.orca.so/v2/solana/pools/poolA");
  });

  it("fails soft (null, never throws) on network errors, HTTP errors and junk, and does not hammer a failing API", async () => {
    const f = vi.fn(async () => {
      throw new Error("boom");
    });
    globalThis.fetch = f as unknown as typeof fetch;
    expect(await fetchOrcaStats("poolB")).toBeNull();
    expect(await fetchOrcaStats("poolB")).toBeNull(); // negative-cached
    expect(f).toHaveBeenCalledTimes(1);
    globalThis.fetch = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
    expect(await fetchOrcaStats("poolC")).toBeNull();
    globalThis.fetch = (async () => new Response("{not json", { status: 200 })) as unknown as typeof fetch;
    expect(await fetchOrcaStats("poolD")).toBeNull();
  });

  it("passes a 5 s timeout signal", async () => {
    const f = vi.fn(async (_u: unknown, init?: RequestInit) => {
      expect(init?.signal).toBeDefined();
      return new Response(JSON.stringify(orcaFx), { status: 200 });
    });
    globalThis.fetch = f as unknown as typeof fetch;
    await fetchOrcaStats("poolE");
    expect(f).toHaveBeenCalled();
  });
});

describe("net yield with the effective fee (NVDAx-like inputs)", () => {
  // Coverage at the base fee just under 1 (net negative), effective fee 2.115× base (the judge's 4.23 bp vs 2 bp) -> coverage above 1 (net positive).
  const P = 200;
  const common = { P, Lactive: 5e6, Lfee: 5e6, sigma: 0.45, protocolFeeRate: 1300 };
  const Vstar = breakevenVolumeQuotePerYear({ ...common, feeRate: 0.0002 });
  const volumeQuotePerYear = 0.9 * Vstar;
  const range = (pct: number) => ({ Pa: P * (1 - pct), Pb: P * (1 + pct) });

  it("base fee: negative; effective fee (2.115× base): positive", () => {
    const base = yieldModel({ ...common, ...range(0.1), feeRate: 0.0002, volumeQuotePerYear });
    const eff = yieldModel({ ...common, ...range(0.1), feeRate: 0.0002 * 2.115, volumeQuotePerYear });
    expect(base.netApr).toBeLessThan(0);
    expect(base.volumeCoverage).toBeCloseTo(0.9, 9);
    expect(eff.netApr).toBeGreaterThan(0);
    expect(eff.volumeCoverage).toBeCloseTo(0.9 * 2.115, 9);
    // break-even volume falls with the fee in proportion
    expect(breakevenVolumeQuotePerYear({ ...common, feeRate: 0.0002 * 2.115 })).toBeCloseTo(Vstar / 2.115, 3);
  });

  it("range width changes the size of net yield, not its sign, with f_eff too", () => {
    for (const feeRate of [0.0002, 0.0002 * 2.115]) {
      const signs = [0.01, 0.05, 0.1, 0.3, 0.6].map((w) => Math.sign(yieldModel({ ...common, ...range(w), feeRate, volumeQuotePerYear }).netApr));
      expect(new Set(signs).size).toBe(1);
    }
    // and net × value-per-L is the same for every width (both sides are per unit of liquidity)
    const f = 0.0002 * 2.115;
    const perL = [0.05, 0.2].map((w) => {
      const r = range(w);
      return yieldModel({ ...common, ...r, feeRate: f, volumeQuotePerYear }).netApr * valuePerL(P, r.Pa, r.Pb);
    });
    expect(perL[0]).toBeCloseTo(perL[1], 9);
  });
});
