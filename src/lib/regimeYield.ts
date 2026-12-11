// Tokenized-stock regime split of the net-yield estimate (MODEL ESTIMATE).
// For each regime R (US market hours, off-hours + weekend, and the weekday-night / weekend sub-rows) we use only data from R:
//   sigma_R   robust (subsampled 30m) sigma on returns whose endpoints are both in R
//   volume_R  quote-token volume summed from the 5m OHLCV candles that opened in R, divided by the calendar seconds of R in the window
//   LVR drag  sigma_R^2 * sqrt(P) / 4 per unit liquidity / value-per-L   (locked formula)
//   fee rate  p.feeRate is the model's EFFECTIVE fee f_eff (see adaptiveFee.ts): the base fee for static pools, base x measured multiplier for adaptive pools.
//             It is estimated over the trailing <= 24h, so every regime row uses the same f_eff (the adaptive fee is higher in volatile periods, so
//             off-hours rows may be slightly overstated and market-hours rows slightly understated; the table says so).
//   fee APR   lpFee * volume_R(per year) / L_eff,R / value-per-L, where L_eff,R is the volume-weighted harmonic mean of the on-chain liquidity profile
//             L(tick) over the ticks the candles of regime R traversed (same effective-liquidity method as the headline; see liquidity.ts).
//             The profile is today's, applied to the whole 7-day window ("today's distribution = the distribution over the window").
//             A regime with too little data for its own L_eff falls back to the one-tick L (marked `lSource: "one-tick"`).
// Rates are "annualized while in range during regime R"; the time share says how much of the week R covers.
// Open/close transitions: a 30-minute return that straddles 09:30 or 16:00 ET (the market-open repricing, usually the largest LVR event of a tokenized stock) lies wholly in
// neither market hours nor off-hours, so those two rows leave it out and understate LVR. It is reported as its own sub-row ("Open/close transitions", the 50-minute window
// around each weekday open/close: volume, effective L and fees come from the 5m candles in that window, sigma from the straddling returns only), it is part of "All hours",
// and `marketSigma` / `transition` / `note` state the market-hours sigma without and with it and its share of the variance.
import type { Candle } from "./coingecko";
import { MIN_RETURNS_PER_OFFSET, regimeSigma, SECONDS_PER_YEAR, yieldModel, type RegimeKey } from "./lvr";
import { usRegime } from "./regime";
import { leffForSubset, type LiquiditySnapshot } from "./liquidity";
import type { FeeEffective } from "./adaptiveFee";

export const MIN_REGIME_SECONDS = 6 * 3600; // need at least 6h of calendar time in the regime
export const MIN_TRANSITION_RETURNS = 20; // ~4 open/close events (5 straddling 30m returns per event on the 5m grid): below this the transition sigma is not reported
export const TRANSITION_HALF_WINDOW_SEC = 25 * 60; // a 30m return can start up to 25 min before the boundary and end up to 25 min after it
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
  Lfee: number; // liquidity used for the fee side of this row (real units)
  lSource: "effective" | "one-tick";
  lNote: string | null; // why the one-tick fallback was used
};

export type RegimeYieldTable = {
  window: { from: string; to: string; days: number };
  /** The fee every row uses: base fee for static pools, f_eff for adaptive pools, with its source. */
  fee: { adaptive: boolean; baseFeeRate: number; effectiveFeeRate: number; source: FeeEffective["source"]; sourceLabel: string; lowerBound: boolean } | null;
  rows: RegimeYieldRow[];
  marketVsOff: { deltaNetAprPp: number; deltaSigmaPct: number; deltaVolumePct: number } | null; // market minus off+weekend
  /** Straddling (open/close) returns: how many there are and how much of the variance they carry. null when the window has no weekday open or close. */
  transition: {
    boundaries: number; // weekday 09:30 / 16:00 ET boundaries inside the window
    returns: number; // straddling 30m returns (pooled over the 6 grid offsets, overlapping)
    returnsPerOffset: number;
    sigma: number; // sigma of the straddling returns alone (NaN below MIN_TRANSITION_RETURNS)
    sumSq: number; // sum of squared straddling log returns
    varianceShare: number; // straddling sum of squares / sum of squares of every return ("All hours")
    sigmaAllWithout: number; // "All hours" sigma without the straddling returns
    sigmaAllWith: number; // "All hours" sigma (includes them)
    timeShare: number; // fraction of the window inside the 50-minute transition windows
  } | null;
  /** Market-hours sigma (and the net APR it gives, same fee, L and volume as the market-hours row) without and with the straddling returns. null when market hours has no sigma. */
  marketSigma: { withoutTransition: number; withTransition: number; deltaPct: number; netAprWithoutTransition: number; netAprWithTransition: number } | null;
  /** The bias, stated for the table (shown under it by the UI). */
  note: string;
};

const LABELS: Record<RegimeKey | "all", string> = {
  all: "All hours (same window, includes open/close transitions)",
  "open-close-transition": "Open/close transitions (09:30 and 16:00 ET)",
  "us-market-hours+transition": "US market hours + transitions",
  "us-market-hours": "US market hours (Mon–Fri 09:30–16:00 ET)",
  "off-or-weekend": "Off-hours + weekend",
  "off-hours": "Weekday off-hours",
  weekend: "Weekend",
};

export function regimeYieldTable(
  candles5m: Candle[],
  window: { fromSec: number; toSec: number },
  p: { P: number; Pa: number; Pb: number; L: number; feeRate: number; protocolFeeRate: number; quoteUsd: number; fee?: FeeEffective },
  liq?: Pick<LiquiditySnapshot, "candlesL" | "status" | "reason">,
): RegimeYieldTable {
  const from = Math.floor(window.fromSec / SLOT) * SLOT;
  const to = Math.floor(window.toSec / SLOT) * SLOT;
  const kindOf = (t: number) => usRegime((t + SLOT / 2) * 1000); // regime of the 5m slot that opens at t
  // Open/close transition windows: +-25 min around each weekday 09:30 / 16:00 ET boundary (the span any straddling 30m return can cover), as 5m slot starts.
  const transSlots = new Set<number>();
  let boundaries = 0;
  for (let t = from; t < to; t += SLOT) {
    if ((kindOf(t) === "us-market-hours") !== (kindOf(t + SLOT) === "us-market-hours")) {
      boundaries++;
      const B = t + SLOT;
      for (let s = B - TRANSITION_HALF_WINDOW_SEC; s < B + TRANSITION_HALF_WINDOW_SEC; s += SLOT) if (s >= from && s < to) transSlots.add(s);
    }
  }
  const total = Math.max(1, to - from);
  const spec: { key: RegimeKey | "all"; sub: boolean; inRow: (t: number) => boolean }[] = [
    { key: "all", sub: false, inRow: () => true },
    { key: "us-market-hours", sub: false, inRow: (t) => kindOf(t) === "us-market-hours" },
    { key: "open-close-transition", sub: true, inRow: (t) => transSlots.has(t) },
    { key: "off-or-weekend", sub: false, inRow: (t) => kindOf(t) !== "us-market-hours" },
    { key: "off-hours", sub: true, inRow: (t) => kindOf(t) === "off-hours" },
    { key: "weekend", sub: true, inRow: (t) => kindOf(t) === "weekend" },
  ];
  const slots: number[] = [];
  for (let t = from; t < to; t += SLOT) slots.push(t);
  const rows: RegimeYieldRow[] = spec.map(({ key, sub, inRow }) => {
    const secs = slots.reduce((a, t) => a + (inRow(t) ? SLOT : 0), 0);
    let q = 0;
    let n = 0;
    for (const c of candles5m) {
      if (c.t < from || c.t >= to || !inRow(c.t)) continue;
      q += c.v;
      n++;
    }
    const sg = regimeSigma(candles5m, key);
    const isTransition = key === "open-close-transition";
    const sigmaOk = isTransition ? sg.returns >= MIN_TRANSITION_RETURNS && Number.isFinite(sg.sigma) : Number.isFinite(sg.sigma);
    const volPerYear = secs > 0 ? (q / secs) * SECONDS_PER_YEAR : NaN;
    const base = { key, label: LABELS[key], sub, timeShare: secs / total, hours: secs / 3600, sigma: sigmaOk ? sg.sigma : NaN, returnsPerOffset: sg.returnsPerOffset, returns: sg.returns, volumeCandles: n, volumeQuote: q, volumeUsdPerDay: secs > 0 ? ((q / secs) * 86400) * p.quoteUsd : NaN };
    if (secs < MIN_REGIME_SECONDS || !sigmaOk || !(p.quoteUsd > 0)) {
      const reason =
        secs < MIN_REGIME_SECONDS
          ? `only ${(secs / 3600).toFixed(1)}h of this regime in the window (need ${MIN_REGIME_SECONDS / 3600}h)`
          : !sigmaOk
            ? isTransition
              ? `only ${sg.returns} straddling returns (need ${MIN_TRANSITION_RETURNS}, about 4 opens/closes)`
              : `only ${sg.returnsPerOffset} returns per offset (need ${MIN_RETURNS_PER_OFFSET})`
            : "quote USD price unavailable";
      return { ...base, status: "insufficient" as const, reason, feeApr: NaN, lvrDrag: NaN, netApr: NaN, Lfee: NaN, lSource: "effective" as const, lNote: null };
    }
    // Effective liquidity of this regime: candles that opened in the regime's slots only.
    const eff = liq && liq.candlesL.length ? leffForSubset(liq, (t) => t >= from && t < to && inRow(t)) : null;
    const oneTick = !eff || !eff.ok;
    const Lfee = oneTick ? p.L : eff.Leff;
    const lNote = !oneTick ? null : !liq ? "no liquidity profile available" : !liq.candlesL.length ? "liquidity profile unavailable" : `only ${eff?.candles ?? 0} candles with volume in this regime (or ${((eff?.volumeShare ?? 0) * 100).toFixed(0)}% volume coverage)`;
    const y = yieldModel({ P: p.P, Pa: p.Pa, Pb: p.Pb, Lactive: p.L, Lfee, sigma: sg.sigma, feeRate: p.feeRate, protocolFeeRate: p.protocolFeeRate, volumeQuotePerYear: volPerYear });
    return { ...base, status: "ok" as const, reason: null, feeApr: y.feeApr, lvrDrag: y.lvrDrag, netApr: y.netApr, Lfee, lSource: oneTick ? ("one-tick" as const) : ("effective" as const), lNote };
  });
  const m = rows.find((r) => r.key === "us-market-hours")!;
  const o = rows.find((r) => r.key === "off-or-weekend")!;
  const both = m.status === "ok" && o.status === "ok";

  // Market-hours sigma without / with the straddling returns, and the transition bucket's share of the variance.
  const all = regimeSigma(candles5m, "all");
  const tr = regimeSigma(candles5m, "open-close-transition");
  const mw = regimeSigma(candles5m, "us-market-hours+transition");
  const trSecs = slots.reduce((a, t) => a + (transSlots.has(t) ? SLOT : 0), 0);
  const trSigma = tr.returns >= MIN_TRANSITION_RETURNS && tr.seconds > 0 ? Math.sqrt((tr.sumSq / tr.seconds) * SECONDS_PER_YEAR) : NaN;
  const allWithout = all.seconds - tr.seconds > 0 ? Math.sqrt(((all.sumSq - tr.sumSq) / (all.seconds - tr.seconds)) * SECONDS_PER_YEAR) : NaN;
  const transition: RegimeYieldTable["transition"] =
    boundaries > 0 && tr.returns > 0
      ? { boundaries, returns: tr.returns, returnsPerOffset: tr.returnsPerOffset, sigma: trSigma, sumSq: tr.sumSq, varianceShare: all.sumSq > 0 ? tr.sumSq / all.sumSq : NaN, sigmaAllWithout: allWithout, sigmaAllWith: all.sigma, timeShare: trSecs / total }
      : null;
  let marketSigma: RegimeYieldTable["marketSigma"] = null;
  if (m.status === "ok" && Number.isFinite(mw.sigma)) {
    const volPerYear = m.hours > 0 ? (m.volumeQuote / (m.hours * 3600)) * SECONDS_PER_YEAR : NaN;
    const net = (sigma: number) => yieldModel({ P: p.P, Pa: p.Pa, Pb: p.Pb, Lactive: p.L, Lfee: m.Lfee, sigma, feeRate: p.feeRate, protocolFeeRate: p.protocolFeeRate, volumeQuotePerYear: volPerYear }).netApr;
    marketSigma = { withoutTransition: m.sigma, withTransition: mw.sigma, deltaPct: (mw.sigma / m.sigma - 1) * 100, netAprWithoutTransition: m.netApr, netAprWithTransition: net(mw.sigma) };
  }
  const pc = (x: number, d = 0) => (Number.isFinite(x) ? `${(x * 100).toFixed(d)}%` : "n/a");
  const note =
    `Bias: the "US market hours" and "Off-hours" rows keep only 30-minute returns that lie wholly inside their regime. A return that straddles 09:30 or 16:00 ET (the market-open repricing, usually the largest LVR event of a tokenized stock) belongs to neither, so those two rows leave it out and understate LVR. ` +
    (transition
      ? `Here ${transition.returns} straddling returns (${transition.boundaries} opens/closes) carry ${pc(transition.varianceShare)} of the variance of all returns in about ${pc(transition.timeShare, 1)} of the time${Number.isFinite(transition.sigma) ? `, an annualized σ of ${pc(transition.sigma)} over the straddling windows alone` : " (too few for a σ of their own)"}. They are shown in the separate "Open/close transitions" row and included in "All hours"${Number.isFinite(transition.sigmaAllWithout) ? ` (all-hours σ ${pc(transition.sigmaAllWith)} with them, ${pc(transition.sigmaAllWithout)} without)` : ""}. `
      : `This window holds no weekday open or close, or too few straddling returns, to report them separately. `) +
    (marketSigma
      ? `Market-hours σ is ${pc(marketSigma.withoutTransition)} without the straddling returns and ${pc(marketSigma.withTransition)} with them (net APR ${pc(marketSigma.netAprWithoutTransition)} without, ${pc(marketSigma.netAprWithTransition)} with; a straddling return also spans up to 25 minutes of off-hours, so the "with" figure is the upper side).`
      : `Market-hours σ with and without the straddling returns is not available for this window.`);
  return {
    window: { from: new Date(from * 1000).toISOString(), to: new Date(to * 1000).toISOString(), days: (to - from) / 86400 },
    fee: p.fee ? { adaptive: p.fee.adaptive, baseFeeRate: p.fee.baseFeeRate, effectiveFeeRate: p.feeRate, source: p.fee.source, sourceLabel: p.fee.sourceLabel, lowerBound: p.fee.lowerBound } : null,
    rows,
    marketVsOff: both ? { deltaNetAprPp: (m.netApr - o.netApr) * 100, deltaSigmaPct: (m.sigma / o.sigma - 1) * 100, deltaVolumePct: o.volumeUsdPerDay > 0 ? (m.volumeUsdPerDay / o.volumeUsdPerDay - 1) * 100 : NaN } : null,
    transition,
    marketSigma,
    note,
  };
}
