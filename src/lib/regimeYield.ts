// Tokenized-stock regime split of the net-yield estimate (MODEL ESTIMATE).
// For each regime R (US market hours, off-hours + weekend, and the weekday-night / weekend sub-rows) we use only data from R:
//   sigma_R   robust (subsampled 30m) sigma on returns whose endpoints are both in R
//   volume_R  quote-token volume summed from the 5m OHLCV candles that opened in R, divided by the calendar seconds of R in the window
//   LVR drag  sigma_R^2 * sqrt(P) / 4 per unit liquidity / value-per-L   (locked formula)
//   fee APR   lpFee * volume_R(per year) / L / value-per-L
// Rates are "annualized while in range during regime R"; the time share says how much of the week R covers.
import type { Candle } from "./coingecko";
import { MIN_RETURNS_PER_OFFSET, regimeSigma, SECONDS_PER_YEAR, yieldModel, type RegimeKey } from "./lvr";
import { usRegime } from "./regime";

export const MIN_REGIME_SECONDS = 6 * 3600; // need at least 6h of calendar time in the regime
const SLOT = 300;

export type RegimeYieldRow = {
  key: RegimeKey | "all";
  label: string;
  sub: boolean; // shown indented under its headline bucket
  status: "ok" | "insufficient";
  reason: string | null;
  timeShare: number; // fraction of the lookback window
  hours: number;
  sigma: number;
  returnsPerOffset: number;
  returns: number;
  volumeCandles: number; // 5m candles with trades in this regime
  volumeQuote: number; // quote-token units traded in this regime
  volumeUsdPerDay: number; // annualized rate expressed per day
  feeApr: number;
  lvrDrag: number;
  netApr: number;
};

export type RegimeYieldTable = {
  window: { from: string; to: string; days: number };
  rows: RegimeYieldRow[];
  marketVsOff: { deltaNetAprPp: number; deltaSigmaPct: number; deltaVolumePct: number } | null; // market minus off+weekend
};

const LABELS: Record<RegimeKey | "all", string> = {
  all: "All hours (same window)",
  "us-market-hours": "US market hours (Mon–Fri 09:30–16:00 ET)",
  "off-or-weekend": "Off-hours + weekend",
  "off-hours": "Weekday off-hours",
  weekend: "Weekend",
};

export function regimeYieldTable(
  candles5m: Candle[],
  window: { fromSec: number; toSec: number },
  p: { P: number; Pa: number; Pb: number; L: number; feeRate: number; protocolFeeRate: number; quoteUsd: number },
): RegimeYieldTable {
  const from = Math.floor(window.fromSec / SLOT) * SLOT;
  const to = Math.floor(window.toSec / SLOT) * SLOT;
  const seconds: Record<string, number> = { "us-market-hours": 0, "off-hours": 0, weekend: 0 };
  for (let t = from; t < to; t += SLOT) seconds[usRegime((t + SLOT / 2) * 1000)] += SLOT;
  const vol: Record<string, { q: number; n: number }> = { "us-market-hours": { q: 0, n: 0 }, "off-hours": { q: 0, n: 0 }, weekend: { q: 0, n: 0 } };
  for (const c of candles5m) {
    if (c.t < from || c.t >= to) continue;
    const r = vol[usRegime((c.t + SLOT / 2) * 1000)];
    r.q += c.v;
    r.n++;
  }
  const total = Math.max(1, to - from);
  const spec: { key: RegimeKey | "all"; sub: boolean; parts: string[] }[] = [
    { key: "all", sub: false, parts: ["us-market-hours", "off-hours", "weekend"] },
    { key: "us-market-hours", sub: false, parts: ["us-market-hours"] },
    { key: "off-or-weekend", sub: false, parts: ["off-hours", "weekend"] },
    { key: "off-hours", sub: true, parts: ["off-hours"] },
    { key: "weekend", sub: true, parts: ["weekend"] },
  ];
  const rows: RegimeYieldRow[] = spec.map(({ key, sub, parts }) => {
    const secs = parts.reduce((a, k) => a + seconds[k], 0);
    const q = parts.reduce((a, k) => a + vol[k].q, 0);
    const n = parts.reduce((a, k) => a + vol[k].n, 0);
    const sg = regimeSigma(candles5m, key);
    const volPerYear = secs > 0 ? (q / secs) * SECONDS_PER_YEAR : NaN;
    const base = { key, label: LABELS[key], sub, timeShare: secs / total, hours: secs / 3600, sigma: sg.sigma, returnsPerOffset: sg.returnsPerOffset, returns: sg.returns, volumeCandles: n, volumeQuote: q, volumeUsdPerDay: secs > 0 ? ((q / secs) * 86400) * p.quoteUsd : NaN };
    if (secs < MIN_REGIME_SECONDS || !Number.isFinite(sg.sigma) || !(p.quoteUsd > 0)) {
      const reason = secs < MIN_REGIME_SECONDS ? `only ${(secs / 3600).toFixed(1)}h of this regime in the window (need ${MIN_REGIME_SECONDS / 3600}h)` : !Number.isFinite(sg.sigma) ? `only ${sg.returnsPerOffset} returns per offset (need ${MIN_RETURNS_PER_OFFSET})` : "quote USD price unavailable";
      return { ...base, status: "insufficient" as const, reason, feeApr: NaN, lvrDrag: NaN, netApr: NaN };
    }
    const y = yieldModel({ P: p.P, Pa: p.Pa, Pb: p.Pb, Lactive: p.L, sigma: sg.sigma, feeRate: p.feeRate, protocolFeeRate: p.protocolFeeRate, volumeQuotePerYear: volPerYear });
    return { ...base, status: "ok" as const, reason: null, feeApr: y.feeApr, lvrDrag: y.lvrDrag, netApr: y.netApr };
  });
  const m = rows.find((r) => r.key === "us-market-hours")!;
  const o = rows.find((r) => r.key === "off-or-weekend")!;
  const both = m.status === "ok" && o.status === "ok";
  return {
    window: { from: new Date(from * 1000).toISOString(), to: new Date(to * 1000).toISOString(), days: (to - from) / 86400 },
    rows,
    marketVsOff: both ? { deltaNetAprPp: (m.netApr - o.netApr) * 100, deltaSigmaPct: (m.sigma / o.sigma - 1) * 100, deltaVolumePct: o.volumeUsdPerDay > 0 ? (m.volumeUsdPerDay / o.volumeUsdPerDay - 1) * 100 : NaN } : null,
  };
}
