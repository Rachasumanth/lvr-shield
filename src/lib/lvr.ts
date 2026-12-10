// LVR model (MODEL ESTIMATE, never measured).
// Locked formula (Milionis et al., continuous-time CLMM): LVR rate = sigma^2 * L * sqrt(P) / 4
// in quote units per unit time while the price is in range; 0 LVR and 0 fees while out of range.
import type { Candle } from "./coingecko";
import { usRegime, type Regime } from "./regime";

export const SECONDS_PER_YEAR = 365.25 * 24 * 3600;

// ---------- Realized volatility (MEASURED inputs -> sigma used by the model) ----------
export type VolResult = { sigma: number; returns: number; seconds: number; candles: number };

/** Annualized sigma from candle closes. Variance rate = sum(r^2)/sum(dt): missing intervals are never filled. */
export function realizedSigma(candles: Candle[], keep?: (a: Candle, b: Candle) => boolean): VolResult {
  let sumSq = 0;
  let secs = 0;
  let n = 0;
  for (let i = 1; i < candles.length; i++) {
    const a = candles[i - 1];
    const b = candles[i];
    if (a.c <= 0 || b.c <= 0) continue;
    if (keep && !keep(a, b)) continue;
    const dt = b.t - a.t;
    if (dt <= 0) continue;
    const r = Math.log(b.c / a.c);
    sumSq += r * r;
    secs += dt;
    n++;
  }
  const sigma = secs > 0 ? Math.sqrt((sumSq / secs) * SECONDS_PER_YEAR) : NaN;
  return { sigma, returns: n, seconds: secs, candles: candles.length };
}

export function sigmaByRegime(candles: Candle[]): Record<Regime, VolResult> {
  const mk = (reg: Regime) =>
    realizedSigma(candles, (a, b) => usRegime(a.t * 1000) === reg && usRegime(b.t * 1000) === reg && b.t - a.t <= 3600);
  return { "us-market-hours": mk("us-market-hours"), "off-hours": mk("off-hours"), weekend: mk("weekend") };
}

// ---------- Concentrated-liquidity geometry (P = quote per base, real units) ----------
export const lvrRatePerYear = (sigma: number, L: number, P: number) => (sigma * sigma * L * Math.sqrt(P)) / 4;

export type Composition = { base: number; quote: number; value: number; state: "in-range" | "below-range" | "above-range" };

/** Token amounts for liquidity ell in [Pa, Pb] at price P. Below range: 100% base. Above range: 100% quote. */
export function composition(ell: number, P: number, Pa: number, Pb: number): Composition {
  const sa = Math.sqrt(Pa);
  const sb = Math.sqrt(Pb);
  if (P <= Pa) {
    const base = ell * (1 / sa - 1 / sb);
    return { base, quote: 0, value: base * P, state: "below-range" };
  }
  if (P >= Pb) {
    const quote = ell * (sb - sa);
    return { base: 0, quote, value: quote, state: "above-range" };
  }
  const s = Math.sqrt(P);
  const base = ell * (1 / s - 1 / sb);
  const quote = ell * (s - sa);
  return { base, quote, value: base * P + quote, state: "in-range" };
}

export const valuePerL = (P: number, Pa: number, Pb: number) => composition(1, P, Pa, Pb).value;

// ---------- Fee / LVR / net yield for a hypothetical position ----------
export type YieldInputs = {
  P: number; // current price (quote per base)
  Pa: number;
  Pb: number;
  Lactive: number; // pool active liquidity, real units
  sigma: number; // annualized
  feeRate: number; // pool fee fraction (e.g. 0.0004)
  protocolFeeRate?: number; // bps of the fee taken by protocol (0..10000)
  volumeQuotePerYear: number; // 24h volume converted to quote units, annualized (x365)
};
export type YieldResult = {
  inRange: boolean;
  feeApr: number; // fraction per year of position value, while in range
  lvrDrag: number; // fraction per year of position value, while in range
  netApr: number;
  breakevenSigma: number; // sigma at which feeApr == lvrDrag
  lvrQuotePerYearPerL: number;
};

export function yieldModel(i: YieldInputs): YieldResult {
  const v = valuePerL(i.P, i.Pa, i.Pb);
  const inRange = i.P > i.Pa && i.P < i.Pb;
  if (!inRange || v <= 0 || i.Lactive <= 0) {
    return { inRange, feeApr: 0, lvrDrag: 0, netApr: 0, breakevenSigma: NaN, lvrQuotePerYearPerL: 0 };
  }
  const lpFee = i.feeRate * (1 - (i.protocolFeeRate ?? 0) / 10_000);
  const feePerL = (lpFee * i.volumeQuotePerYear) / i.Lactive; // quote per year per unit ell
  const lvrPerL = (i.sigma * i.sigma * Math.sqrt(i.P)) / 4;
  const breakevenSigma = Math.sqrt((4 * feePerL) / Math.sqrt(i.P));
  return { inRange, feeApr: feePerL / v, lvrDrag: lvrPerL / v, netApr: (feePerL - lvrPerL) / v, breakevenSigma, lvrQuotePerYearPerL: lvrPerL };
}

// ---------- Simulated out-of-range downtime ----------
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(rnd: () => number) {
  let u = 0;
  while (u === 0) u = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
}

export type DowntimeResult = { outOfRangeFraction: number; endsOutOfRangeFraction: number; paths: number; horizonDays: number };

/** Seeded GBM Monte Carlo (zero drift). 15-minute steps. Deterministic for a given seed. */
export function simulateDowntime(P: number, Pa: number, Pb: number, sigma: number, horizonDays: number, paths = 1000, seed = 42): DowntimeResult {
  const steps = Math.max(1, Math.round(horizonDays * 96));
  const dt = horizonDays / 365.25 / steps;
  const vol = sigma * Math.sqrt(dt);
  const drift = -0.5 * sigma * sigma * dt;
  const rnd = mulberry32(seed);
  let outSteps = 0;
  let endsOut = 0;
  for (let p = 0; p < paths; p++) {
    let x = Math.log(P);
    for (let s = 0; s < steps; s++) {
      x += drift + vol * gauss(rnd);
      const price = Math.exp(x);
      if (price <= Pa || price >= Pb) outSteps++;
    }
    const end = Math.exp(x);
    if (end <= Pa || end >= Pb) endsOut++;
  }
  return { outOfRangeFraction: outSteps / (paths * steps), endsOutOfRangeFraction: endsOut / paths, paths, horizonDays };
}

/** Replay recorded candles: for every rolling start, center range = [lo, hi] x start price; time-weighted out-of-range fraction. */
export function replayDowntime(candles: Candle[], lo: number, hi: number, horizonSec: number, stepSec = 3600): { outOfRangeFraction: number; windows: number } {
  if (candles.length < 2) return { outOfRangeFraction: NaN, windows: 0 };
  let outTime = 0;
  let total = 0;
  let windows = 0;
  const first = candles[0].t;
  const last = candles[candles.length - 1].t;
  let j = 0;
  for (let s = first; s + horizonSec <= last; s += stepSec) {
    while (j + 1 < candles.length && candles[j + 1].t <= s) j++;
    const p0 = candles[j].c;
    const a = p0 * lo;
    const b = p0 * hi;
    let wOut = 0;
    let wTot = 0;
    for (let k = j; k < candles.length && candles[k].t < s + horizonSec; k++) {
      const t0 = Math.max(candles[k].t, s);
      const t1 = Math.min(k + 1 < candles.length ? candles[k + 1].t : s + horizonSec, s + horizonSec);
      const dt = t1 - t0;
      if (dt <= 0) continue;
      wTot += dt;
      const px = candles[k].c;
      if (px <= a || px >= b) wOut += dt;
    }
    if (wTot > 0) {
      outTime += wOut;
      total += wTot;
      windows++;
    }
  }
  return { outOfRangeFraction: total > 0 ? outTime / total : NaN, windows };
}

// ---------- Stress planner ----------
export type StressScenario = { label: string; priceShockPct: number; sigmaMultiplier: number };
export type StressRow = {
  label: string;
  priceShockPct: number;
  sigmaMultiplier: number;
  price: number;
  state: Composition["state"];
  baseShare: number; // share of position value held in base token after the shock
  valueVsHodlPct: number; // position value / (initial amounts held) - 1, at shocked price
  feeApr: number;
  lvrDrag: number;
  netApr: number;
  downtime: DowntimeResult;
};

export const DEFAULT_SCENARIOS: StressScenario[] = [
  { label: "Baseline", priceShockPct: 0, sigmaMultiplier: 1 },
  { label: "σ ×2", priceShockPct: 0, sigmaMultiplier: 2 },
  { label: "σ ×3", priceShockPct: 0, sigmaMultiplier: 3 },
  { label: "Price −10%", priceShockPct: -10, sigmaMultiplier: 1 },
  { label: "Price +10%", priceShockPct: 10, sigmaMultiplier: 1 },
  { label: "Price −25%", priceShockPct: -25, sigmaMultiplier: 1 },
  { label: "Price +25%", priceShockPct: 25, sigmaMultiplier: 1 },
  { label: "Crash −40% & σ ×3", priceShockPct: -40, sigmaMultiplier: 3 },
];

export function stressPlan(base: YieldInputs, horizonDays: number, scenarios: StressScenario[] = DEFAULT_SCENARIOS): StressRow[] {
  const init = composition(1, base.P, base.Pa, base.Pb);
  return scenarios.map((s) => {
    const P = base.P * (1 + s.priceShockPct / 100);
    const sigma = base.sigma * s.sigmaMultiplier;
    const comp = composition(1, P, base.Pa, base.Pb);
    const hodl = init.base * P + init.quote;
    // Active L is held constant across scenarios (documented assumption); the shocked price changes only P and the in-range test.
    const y = yieldModel({ ...base, P, sigma });
    return {
      label: s.label,
      priceShockPct: s.priceShockPct,
      sigmaMultiplier: s.sigmaMultiplier,
      price: P,
      state: comp.state,
      baseShare: comp.value > 0 ? (comp.base * P) / comp.value : NaN,
      valueVsHodlPct: hodl > 0 ? (comp.value / hodl - 1) * 100 : NaN,
      feeApr: y.feeApr,
      lvrDrag: y.lvrDrag,
      netApr: y.netApr,
      downtime: simulateDowntime(P, base.Pa, base.Pb, sigma, horizonDays, 400, 7),
    };
  });
}

// ---------- Cross-venue divergence (MEASURED) ----------
export function divergenceBps(poolPrice: number, refPrice: number): number {
  return ((poolPrice - refPrice) / refPrice) * 10_000;
}

/** Align a pool candle series with a reference series (nearest ref sample within maxGapMs) and return divergence in bps. */
export function divergenceSeries(pool: Candle[], ref: [number, number][], maxGapMs: number): { t: number; bps: number }[] {
  const out: { t: number; bps: number }[] = [];
  let j = 0;
  for (const c of pool) {
    const tMs = c.t * 1000;
    while (j + 1 < ref.length && Math.abs(ref[j + 1][0] - tMs) <= Math.abs(ref[j][0] - tMs)) j++;
    if (ref.length && Math.abs(ref[j][0] - tMs) <= maxGapMs && ref[j][1] > 0) out.push({ t: tMs, bps: divergenceBps(c.c, ref[j][1]) });
  }
  return out;
}

export function summarizeDivergence(series: { t: number; bps: number }[]) {
  if (!series.length) return { n: 0, meanAbsBps: NaN, p95AbsBps: NaN, meanBps: NaN };
  const abs = series.map((s) => Math.abs(s.bps)).sort((a, b) => a - b);
  const mean = series.reduce((a, s) => a + s.bps, 0) / series.length;
  return { n: series.length, meanAbsBps: abs.reduce((a, b) => a + b, 0) / abs.length, p95AbsBps: abs[Math.floor(0.95 * (abs.length - 1))], meanBps: mean };
}
