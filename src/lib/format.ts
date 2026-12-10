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
