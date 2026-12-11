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

// ---------- Noise-robust sigma (the sigma the board and the model use) ----------
// Pool prices carry microstructure noise (bid/ask bounce, routing, stale quotes). Squared 5-minute returns therefore
// overstate variance (measured SOL/USDC 7d: 5m = 155% vs 60m = 118% vs CoinGecko reference = 116%), and LVR scales with sigma^2.
// Estimator: SUBSAMPLED REALIZED VARIANCE at a coarser interval, averaged over every 5-minute grid offset
// (Zhang, Mykland & Ait-Sahalia 2005 "sparse sampling + subsampling average"). For sampling interval D = k * 5m there are k grids shifted
// by 5m each; each grid yields a realized variance, and the k values are pooled (sum r^2 / sum dt). Averaging over offsets uses
// every 5m observation (lower variance than one sparse grid) while the D-spaced returns keep noise at O(1/D) instead of O(1/5m).
// Primary D = 30m (uses 6 offsets); 60m (12 offsets) is reported alongside as a cross-check.
// Gaps: a grid point exists only if the pool has a candle closing at that instant. Returns are formed ONLY between consecutive
// existing grid points of the same offset, divided by the real elapsed time dt (no price is ever invented for a missing candle).
export const CANDLE_SEC = 300;
export const ROBUST_SAMPLE_SEC = 1800;
export const CROSSCHECK_SAMPLE_SEC = 3600;
export const MAX_RETURN_GAP_SEC = 2 * 3600; // returns spanning more than 2h of no data are discarded
export const MIN_RETURNS_PER_OFFSET = 30; // below this the estimate is reported as insufficient data (NaN), never as a number

export type SigmaEstimate = {
  estimator: string;
  sampleSec: number;
  offsets: number;
  sigma: number; // annualized; NaN when insufficient
  returns: number; // total returns pooled over all offsets (overlapping, so not independent)
  returnsPerOffset: number; // average returns per offset (~ effective independent sample)
  seconds: number; // sum of real elapsed time over the returns
  fromSec: number | null; // first / last grid price used
  toSec: number | null;
};

/** Subsampled realized variance: see block comment above. `keep(aSec, bSec)` can restrict pairs (regime split). */
export function subsampledSigma(
  candles: Candle[],
  opts: { sampleSec: number; baseSec?: number; maxGapSec?: number; minPerOffset?: number; keep?: (aSec: number, bSec: number) => boolean; name?: string },
): SigmaEstimate {
  const base = opts.baseSec ?? CANDLE_SEC;
  const D = opts.sampleSec;
  const maxGap = opts.maxGapSec ?? MAX_RETURN_GAP_SEC;
  const minPer = opts.minPerOffset ?? MIN_RETURNS_PER_OFFSET;
  const offsets = Math.max(1, Math.round(D / base));
  // grid price at a candle's CLOSE time (t + base) = its close
  const byResidue = new Map<number, [number, number][]>();
  for (const c of candles) {
    if (!(c.c > 0)) continue;
    const tc = c.t + base;
    const res = tc % D;
    let arr = byResidue.get(res);
    if (!arr) byResidue.set(res, (arr = []));
    arr.push([tc, c.c]);
  }
  let sumSq = 0;
  let secs = 0;
  let n = 0;
  let from: number | null = null;
  let to: number | null = null;
  for (const arr of byResidue.values()) {
    arr.sort((x, y) => x[0] - y[0]);
    for (let i = 1; i < arr.length; i++) {
      const [ta, pa] = arr[i - 1];
      const [tb, pb] = arr[i];
      const dt = tb - ta;
      if (dt <= 0 || dt > maxGap) continue;
      if (opts.keep && !opts.keep(ta, tb)) continue;
      const r = Math.log(pb / pa);
      sumSq += r * r;
      secs += dt;
      n++;
      if (from === null || ta < from) from = ta;
      if (to === null || tb > to) to = tb;
    }
  }
  const perOffset = n / offsets;
  const ok = secs > 0 && perOffset >= minPer;
  return {
    estimator: opts.name ?? (D === base ? `naive ${base / 60}m realized variance` : `subsampled realized variance, ${D / 60}m returns averaged over ${offsets} offsets of ${base / 60}m`),
    sampleSec: D,
    offsets,
    sigma: ok ? Math.sqrt((sumSq / secs) * SECONDS_PER_YEAR) : NaN,
    returns: n,
    returnsPerOffset: +perOffset.toFixed(1),
    seconds: secs,
    fromSec: from,
    toSec: to,
  };
}

/** Annualized sigma of a (ms, price) series from consecutive-sample returns using real elapsed time; clipped to [fromSec, toSec]. */
export function seriesSigma(series: [number, number][], fromSec?: number, toSec?: number, maxGapSec = 3 * 3600, minReturns = MIN_RETURNS_PER_OFFSET): SigmaEstimate {
  const pts = series.filter(([t, p]) => p > 0 && (fromSec === undefined || t / 1000 >= fromSec) && (toSec === undefined || t / 1000 <= toSec)).sort((a, b) => a[0] - b[0]);
  let sumSq = 0;
  let secs = 0;
  let n = 0;
  for (let i = 1; i < pts.length; i++) {
    const dt = (pts[i][0] - pts[i - 1][0]) / 1000;
    if (dt <= 0 || dt > maxGapSec) continue;
    const r = Math.log(pts[i][1] / pts[i - 1][1]);
    sumSq += r * r;
    secs += dt;
    n++;
  }
  const medDt = n ? secs / n : 0;
  return {
    estimator: "CoinGecko reference series, realized variance of consecutive returns",
    sampleSec: Math.round(medDt),
    offsets: 1,
    sigma: secs > 0 && n >= minReturns ? Math.sqrt((sumSq / secs) * SECONDS_PER_YEAR) : NaN,
    returns: n,
    returnsPerOffset: n,
    seconds: secs,
    fromSec: pts.length ? pts[0][0] / 1000 : null,
    toSec: pts.length ? pts[pts.length - 1][0] / 1000 : null,
  };
}

export const ROBUST_ESTIMATOR = "Subsampled realized variance (30m returns, averaged over 6 offsets of 5m)";
export const SIGMA_DIVERGENCE_FLAG = 0.25; // warn when |robust / reference - 1| exceeds this

export type SigmaSet = {
  estimator: string;
  sampleSec: number;
  offsets: number;
  window: { from: string | null; to: string | null };
  returns: number;
  returnsPerOffset: number;
  robust: number; // the sigma used by the board and the model (NaN = insufficient data)
  robust60m: number;
  naive5m: number; // noisy: shown for transparency only
  reference: number; // CoinGecko reference series over the same window
  referenceReturns: number;
  referenceSampleSec: number;
  referenceWindow: { from: string | null; to: string | null };
  robustVsReferencePct: number | null; // robust / reference - 1
  flagged: boolean; // |robustVsReferencePct| > 25%
};

export function sigmaSet(candles5m: Candle[], refSeries: [number, number][] | null, windowSec?: { from: number; to: number }): SigmaSet {
  const robust = subsampledSigma(candles5m, { sampleSec: ROBUST_SAMPLE_SEC, name: ROBUST_ESTIMATOR });
  const r60 = subsampledSigma(candles5m, { sampleSec: CROSSCHECK_SAMPLE_SEC });
  const naive = subsampledSigma(candles5m, { sampleSec: CANDLE_SEC, name: "naive 5m realized variance (microstructure noise inflates this)" });
  const from = windowSec?.from ?? (robust.fromSec ?? undefined);
  const to = windowSec?.to ?? (robust.toSec ?? undefined);
  const ref = refSeries ? seriesSigma(refSeries, from, to) : null;
  const iso = (x: number | null) => (x === null ? null : new Date(x * 1000).toISOString());
  const rel = ref && Number.isFinite(ref.sigma) && Number.isFinite(robust.sigma) ? robust.sigma / ref.sigma - 1 : null;
  return {
    estimator: robust.estimator,
    sampleSec: robust.sampleSec,
    offsets: robust.offsets,
    window: { from: iso(robust.fromSec), to: iso(robust.toSec) },
    returns: robust.returns,
    returnsPerOffset: robust.returnsPerOffset,
    robust: robust.sigma,
    robust60m: r60.sigma,
    naive5m: naive.sigma,
    reference: ref?.sigma ?? NaN,
    referenceReturns: ref?.returns ?? 0,
    referenceSampleSec: ref?.sampleSec ?? 0,
    referenceWindow: { from: iso(ref?.fromSec ?? null), to: iso(ref?.toSec ?? null) },
    robustVsReferencePct: rel === null ? null : rel * 100,
    flagged: rel !== null && Math.abs(rel) > SIGMA_DIVERGENCE_FLAG,
  };
}

// ---------- Regime split (robust estimator on each regime's returns) ----------
export type RegimeSigma = { sigma: number; returns: number; returnsPerOffset: number; seconds: number };
export type RegimeKey = Regime | "off-or-weekend" | "all";
const inRegime = (key: RegimeKey, tSec: number) => {
  const r = usRegime(tSec * 1000);
  if (key === "all") return true;
  return key === "off-or-weekend" ? r !== "us-market-hours" : r === key;
};
/** A return counts toward a regime only when BOTH of its endpoints (and so the whole <=2h interval) are in that regime. */
export function regimeSigma(candles5m: Candle[], key: RegimeKey): RegimeSigma {
  const e = subsampledSigma(candles5m, { sampleSec: ROBUST_SAMPLE_SEC, keep: (a, b) => inRegime(key, a) && inRegime(key, b) });
  return { sigma: e.sigma, returns: e.returns, returnsPerOffset: e.returnsPerOffset, seconds: e.seconds };
}
export function sigmaByRegime(candles5m: Candle[]): Record<RegimeKey, RegimeSigma> {
  const keys: RegimeKey[] = ["us-market-hours", "off-hours", "weekend", "off-or-weekend", "all"];
  return Object.fromEntries(keys.map((k) => [k, regimeSigma(candles5m, k)])) as Record<RegimeKey, RegimeSigma>;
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
  Lactive: number; // pool active liquidity AT THE CURRENT TICK, real units (one-tick L). Used for fees only when Lfee is not given.
  /**
   * Liquidity used for the FEE side, real units. Pass the effective liquidity L_eff (volume-weighted harmonic mean of L over the ticks the volume traded through,
   * see liquidity.ts): fee per unit liquidity = lpFee * V / L_eff. When omitted the one-tick Lactive is used. NaN = "insufficient liquidity data":
   * every fee-dependent output is NaN, the LVR drag (which does not depend on L) is still computed.
   */
  Lfee?: number;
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
  breakevenSigma: number; // sigma at which feeApr == lvrDrag (independent of range width)
  breakevenVolumeQuotePerYear: number; // volume (quote units / year) at which feeApr == lvrDrag, at the given sigma (independent of range width)
  volumeCoverage: number; // actual volume / breakeven volume (== feeApr / lvrDrag while in range)
  lvrQuotePerYearPerL: number;
  feeQuotePerYearPerL: number; // lpFee * V / L_fee
};

const lpFeeOf = (i: Pick<YieldInputs, "feeRate" | "protocolFeeRate">) => i.feeRate * (1 - (i.protocolFeeRate ?? 0) / 10_000);
const feeSideL = (i: Pick<YieldInputs, "Lactive" | "Lfee">) => (i.Lfee === undefined ? i.Lactive : i.Lfee);

/**
 * Volume at which fee income per unit liquidity equals LVR per unit liquidity.
 * feePerL = lpFee * V / L_fee and lvrPerL = sigma^2 * sqrt(P) / 4 (per unit liquidity), so V* = sigma^2 * L_fee * sqrt(P) / (4 * lpFee)
 * = V * lvrPerL / feePerL. Coverage = V / V* = feePerL / lvrPerL = fee APR / LVR drag, exactly.
 */
export function breakevenVolumeQuotePerYear(i: Pick<YieldInputs, "P" | "Lactive" | "Lfee" | "sigma" | "feeRate" | "protocolFeeRate">): number {
  const lpFee = lpFeeOf(i);
  const L = feeSideL(i);
  return lpFee > 0 && L > 0 ? (i.sigma * i.sigma * L * Math.sqrt(i.P)) / (4 * lpFee) : NaN;
}

export function yieldModel(i: YieldInputs): YieldResult {
  const v = valuePerL(i.P, i.Pa, i.Pb);
  const inRange = i.P > i.Pa && i.P < i.Pb;
  const lpFee = lpFeeOf(i);
  const L = feeSideL(i);
  const feePerL = L > 0 ? (lpFee * i.volumeQuotePerYear) / L : NaN; // quote per year per unit ell
  const breakevenSigma = L > 0 ? Math.sqrt((4 * feePerL) / Math.sqrt(i.P)) : NaN;
  const beVol = breakevenVolumeQuotePerYear(i);
  const coverage = beVol > 0 ? i.volumeQuotePerYear / beVol : NaN;
  if (!inRange || v <= 0) {
    return { inRange, feeApr: 0, lvrDrag: 0, netApr: 0, breakevenSigma, breakevenVolumeQuotePerYear: beVol, volumeCoverage: coverage, lvrQuotePerYearPerL: 0, feeQuotePerYearPerL: feePerL };
  }
  const lvrPerL = (i.sigma * i.sigma * Math.sqrt(i.P)) / 4;
  return { inRange, feeApr: feePerL / v, lvrDrag: lvrPerL / v, netApr: (feePerL - lvrPerL) / v, breakevenSigma, breakevenVolumeQuotePerYear: beVol, volumeCoverage: coverage, lvrQuotePerYearPerL: lvrPerL, feeQuotePerYearPerL: feePerL };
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

export const MIN_NON_OVERLAPPING_WINDOWS = 10;

export type ReplayResult = {
  sufficient: boolean; // false => show "insufficient history", never a number
  reason: string | null;
  outOfRangeFraction: number; // point estimate, NaN when insufficient (see assumption on within-candle occupancy below)
  lowerBound: number; // only candles lying ENTIRELY outside the range count as out of range
  upperBound: number; // any candle whose high/low touches or crosses an edge counts as out of range
  breachRate: number; // share of windows in which some candle's HIGH/LOW touched an edge (path-wise breach probability)
  windows: number; // rolling windows (overlapping, hourly step)
  nonOverlapping: number; // floor(lookback / horizon): the independent sample size
  lookbackDays: number;
  horizonDays: number;
  candles: number; // real candles used (gaps are carried flat at the previous close: a pool price cannot move without trades)
};

/**
 * Replay recorded OHLC candles. For every rolling start (hourly step) the range is [lo, hi] x the start price (lo/hi are ratios to the
 * entry price, so the same relative range as the Monte Carlo), and the window is `horizonSec` long.
 * Breach detection uses each candle's HIGH and LOW, not only the close. Time-out-of-range per candle assumes the price occupies the
 * candle's [low, high] span uniformly (fraction of the span outside the range); rigorous lower/upper bounds are returned alongside.
 * Intervals without a candle (no swaps) are carried flat at the previous close: no new price is invented.
 */
export function replayDowntime(
  candles: Candle[],
  lo: number,
  hi: number,
  horizonSec: number,
  opts: { barSec?: number; stepSec?: number; toSec?: number; minNonOverlapping?: number } = {},
): ReplayResult {
  const bar = opts.barSec ?? 3600;
  const step = Math.max(1, Math.round((opts.stepSec ?? 3600) / bar));
  const minNon = opts.minNonOverlapping ?? MIN_NON_OVERLAPPING_WINDOWS;
  const H = Math.max(1, Math.round(horizonSec / bar));
  const empty = (reason: string, lookbackSec = 0): ReplayResult => ({ sufficient: false, reason, outOfRangeFraction: NaN, lowerBound: NaN, upperBound: NaN, breachRate: NaN, windows: 0, nonOverlapping: Math.floor(lookbackSec / horizonSec), lookbackDays: lookbackSec / 86400, horizonDays: horizonSec / 86400, candles: candles.length });
  if (candles.length < 2) return empty("fewer than 2 candles");
  const first = candles[0].t;
  const endSec = Math.max(opts.toSec ?? 0, candles[candles.length - 1].t + bar);
  const N = Math.floor((endSec - first) / bar);
  const lookbackSec = N * bar;
  if (N < H) return empty("history is shorter than the horizon", lookbackSec);
  // dense bar grid; missing bars carried flat at the previous close
  const o = new Float64Array(N);
  const h = new Float64Array(N);
  const l = new Float64Array(N);
  const c = new Float64Array(N);
  const byIdx = new Map<number, Candle>();
  for (const k of candles) byIdx.set(Math.floor((k.t - first) / bar), k);
  let prev = candles[0].o > 0 ? candles[0].o : candles[0].c;
  for (let i = 0; i < N; i++) {
    const k = byIdx.get(i);
    if (k) {
      o[i] = k.o;
      h[i] = Math.max(k.h, k.o, k.c);
      l[i] = Math.min(k.l, k.o, k.c);
      c[i] = k.c;
      prev = k.c;
    } else {
      o[i] = h[i] = l[i] = c[i] = prev;
    }
  }
  let sumPoint = 0;
  let sumLow = 0;
  let sumUp = 0;
  let breached = 0;
  let windows = 0;
  for (let s = 0; s + H <= N; s += step) {
    const p0 = o[s];
    const a = p0 * lo;
    const b = p0 * hi;
    let point = 0;
    let low = 0;
    let up = 0;
    let breach = false;
    for (let i = s; i < s + H; i++) {
      const touch = l[i] <= a || h[i] >= b;
      if (touch) {
        up++;
        breach = true;
      }
      if (h[i] <= a || l[i] >= b) {
        low++;
        point++;
      } else if (touch) {
        const span = h[i] - l[i];
        point += span > 0 ? (Math.max(0, Math.min(h[i], a) - l[i]) + Math.max(0, h[i] - Math.max(l[i], b))) / span : 1;
      }
    }
    sumPoint += point / H;
    sumLow += low / H;
    sumUp += up / H;
    if (breach) breached++;
    windows++;
  }
  const nonOverlapping = Math.floor(lookbackSec / horizonSec);
  const sufficient = windows > 0 && nonOverlapping >= minNon;
  const nan = (x: number) => (sufficient ? x : NaN);
  return {
    sufficient,
    reason: sufficient ? null : `only ${nonOverlapping} non-overlapping ${(horizonSec / 86400).toFixed(0)}d windows in ${(lookbackSec / 86400).toFixed(0)}d of history (need ${minNon})`,
    outOfRangeFraction: nan(sumPoint / Math.max(1, windows)),
    lowerBound: nan(sumLow / Math.max(1, windows)),
    upperBound: nan(sumUp / Math.max(1, windows)),
    breachRate: nan(breached / Math.max(1, windows)),
    windows,
    nonOverlapping,
    lookbackDays: lookbackSec / 86400,
    horizonDays: horizonSec / 86400,
    candles: candles.length,
  };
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

/**
 * Align a pool candle series with a reference series (nearest ref sample within maxGapMs) and return divergence in bps.
 * A candle's close price is the pool price at (open + candleSec), so it is compared with the reference at that instant.
 */
export function divergenceSeries(pool: Candle[], ref: [number, number][], maxGapMs: number, candleSec = 0): { t: number; bps: number }[] {
  const out: { t: number; bps: number }[] = [];
  let j = 0;
  for (const c of pool) {
    const tMs = (c.t + candleSec) * 1000;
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
