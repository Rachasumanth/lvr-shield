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
