export const usd = (x: number | null | undefined) => {
  if (x == null || !Number.isFinite(x)) return "n/a";
  if (Math.abs(x) >= 1e9) return `$${(x / 1e9).toFixed(2)}B`;
  if (Math.abs(x) >= 1e6) return `$${(x / 1e6).toFixed(2)}M`;
  if (Math.abs(x) >= 1e3) return `$${(x / 1e3).toFixed(1)}K`;
  return `$${x.toFixed(2)}`;
};
export const pct = (x: number | null | undefined, d = 1) => (x == null || !Number.isFinite(x) ? "n/a" : `${(x * 100).toFixed(d)}%`);
export const pct0 = (x: number | null | undefined, d = 2) => (x == null || !Number.isFinite(x) ? "n/a" : `${x.toFixed(d)}%`);
export const bps = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? "n/a" : `${x >= 0 ? "+" : ""}${x.toFixed(1)} bps`);
export const price = (x: number | null | undefined) => {
  if (x == null || !Number.isFinite(x)) return "n/a";
  if (x === 0) return "0";
  const a = Math.abs(x);
  if (a >= 1000) return x.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (a >= 1) return x.toFixed(4);
  if (a >= 0.0001) return x.toFixed(6);
  return x.toExponential(3);
};
export const sci = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? "n/a" : x.toExponential(4));
export const num2 = (x: number | null | undefined, d = 2) => (x == null || !Number.isFinite(x) ? "n/a" : x.toFixed(d));
/** Fraction as percent, or an explicit "insufficient data" string (never NaN or a made-up number). */
export const pctOrInsufficient = (x: number | null | undefined, d = 0) => (x == null || !Number.isFinite(x) ? "insufficient data" : `${(x * 100).toFixed(d)}%`);
export const mult = (x: number | null | undefined, d = 2) => (x == null || !Number.isFinite(x) ? "n/a" : `${x.toFixed(d)}×`);
/** Mean |divergence| in bps with a sample-size-aware fallback: "n/a" when there are too few samples. */
export const divergenceCell = (d: { sufficient: boolean; n: number; meanAbsBps: number | null; minSamples: number } | undefined) =>
  d && d.sufficient && d.meanAbsBps != null && Number.isFinite(d.meanAbsBps) ? `${d.meanAbsBps.toFixed(1)} bps` : "n/a";
export const divergenceTip = (d: { sufficient: boolean; n: number; p95AbsBps: number | null; minSamples: number } | undefined) =>
  !d
    ? "Divergence unavailable"
    : d.sufficient
      ? `Mean |pool close − CoinGecko reference| over the last 24h: ${d.n} five-minute samples, p95 ${d.p95AbsBps != null && Number.isFinite(d.p95AbsBps) ? d.p95AbsBps.toFixed(1) : "n/a"} bps`
      : `n/a: only ${d.n} aligned samples in the last 24h (need at least ${d.minSamples}); the reference series or pool candles are too sparse`;
/** Fee APR with a visible "insufficient liquidity data" state (never NaN) and the one-tick-L instability tooltip text. */
export type LiqLike = { status: "ok" | "insufficient"; reason: string | null; Lnow: number; Leff: number; ratio: number; flagged: boolean; misstatementPct: number | null; threshold: number; slot: number; asOf: string };
export const liqMisstatement = (l: Pick<LiqLike, "misstatementPct">) =>
  l.misstatementPct == null || !Number.isFinite(l.misstatementPct) ? "n/a" : `${l.misstatementPct >= 0 ? "overstate" : "understate"} fee APR by ${Math.abs(l.misstatementPct).toFixed(0)}%`;
export const liqFlagText = (l: LiqLike) =>
  `Liquidity near the current price is concentrated at few ticks: the one-tick L now (${sci(l.Lnow)}) differs from the effective L over the ticks traded in the last 24h (${sci(l.Leff)}) by ${((l.ratio - 1) * 100).toFixed(0)}% (threshold ${(l.threshold * 100).toFixed(0)}%). One-tick L would ${liqMisstatement(l)}. The board uses the effective L.`;
export const liqTip = (l: LiqLike) =>
  l.status !== "ok"
    ? `${l.reason ?? "insufficient liquidity data"}. Fee APR needs the effective liquidity over the traded ticks and is not shown without it.`
    : `Fee APR uses effective L ${sci(l.Leff)} (24h, volume-weighted harmonic mean over traded ticks); one-tick L now ${sci(l.Lnow)} (ratio ${l.ratio.toFixed(2)}). On-chain read at slot ${l.slot}, ${l.asOf.slice(11, 19)} UTC.${l.flagged ? " " + liqFlagText(l) : ""}`;

// ---------- Fees: base vs effective (adaptive-fee pools) and the on-chain fee check ----------
/** A fee given as a fraction (0.0002), shown in basis points. */
export const feeBp = (f: number | null | undefined, d = 2) => (f == null || !Number.isFinite(f) ? "n/a" : `${(f * 1e4).toFixed(d)} bp`);
export type FeeLike = { adaptive: boolean; baseFeeRate: number; effectiveFeeRate: number; multiplier: number; rawMultiplier: number | null; source: string; sourceLabel: string; lowerBound: boolean; clamp: "low" | "high" | null; windowMin: number | null; orca24h: number | null; note: string | null };
export type FeeCheckLike = {
  status: "ok" | "short" | "unavailable";
  reason: string | null;
  sufficient: boolean;
  minWindowMin: number;
  window: { fromSec: number; toSec: number; lengthSec: number; samples: number; maxGapSec: number } | null;
  samplesStored: number;
  realized: { quotePerL: number; quotePerLPerYear: number } | null;
  modeled: { quotePerL: number; quotePerLPerYear: number; volumeQuote: number } | null;
  ratio: number | null;
};
export const duration = (sec: number | null | undefined) => {
  if (sec == null || !Number.isFinite(sec)) return "n/a";
  if (sec < 90) return `${Math.round(sec)} s`;
  if (sec < 5400) return `${Math.round(sec / 60)} min`;
  return `${(sec / 3600).toFixed(1)} h`;
};
/** Tooltip for the fee a pool's yield is computed with. */
export const feeTip = (f: FeeLike) =>
  !f.adaptive
    ? `Static-fee pool: fee ${feeBp(f.baseFeeRate)} (Orca Whirlpool account feeRate).`
    : `Adaptive-fee pool. Base fee ${feeBp(f.baseFeeRate)} (account feeRate). The model uses the effective fee ${feeBp(f.effectiveFeeRate)} = ${f.multiplier.toFixed(2)}× base. Source: ${f.sourceLabel}.${f.lowerBound ? " Fee APR is a lower bound." : ""}${f.clamp ? ` Clamped (${f.note ?? ""}).` : ""}${f.orca24h != null ? ` Cross-check, Orca public 24h fees/volume: ${feeBp(f.orca24h)}.` : ""}`;
/** Short cell text for the board's fee-check column: the measured ÷ modeled fee per unit liquidity. */
export const feeRatioCell = (c: FeeCheckLike) => (c.ratio != null && Number.isFinite(c.ratio) ? `${c.ratio.toFixed(2)}×` : "n/a");
export const feeCheckTip = (c: FeeCheckLike) => {
  if (!c.window || c.ratio == null) return c.reason ? `Fee check unavailable: ${c.reason}. Samples stored: ${c.samplesStored}.` : "Fee check unavailable.";
  return `On-chain fee growth (MEASURED) ÷ base fee × volume ÷ L_eff (MODEL) over ${duration(c.window.lengthSec)} (${c.window.samples} samples): ${c.ratio.toFixed(2)}×.${c.sufficient ? "" : ` ${c.reason ?? "Window shorter than the minimum"}: shown for information, not used for the fee.`} ≈1 on a static pool means L_eff reproduces the chain; above 1 on an adaptive pool means a higher effective fee.`;
};

/** Orca tick array: 88 ticks, `tickSpacing` apart. Start index of the array that holds `tick`, and its span in tick-index units (88 × spacing). */
export const TICK_ARRAY_SIZE = 88;
export const tickArraySpan = (tickSpacing: number) => TICK_ARRAY_SIZE * tickSpacing;
export const tickArrayStart = (tick: number, tickSpacing: number) => Math.floor(tick / tickArraySpan(tickSpacing)) * tickArraySpan(tickSpacing);
