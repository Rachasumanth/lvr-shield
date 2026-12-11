// Data-quality guards, computed once per pool snapshot from the shared core (no extra CoinGecko or RPC call).
// Each flag has a severity (warn | bad), a one-line reason with the numbers behind it, and the raw values. Nothing here hides or changes a number:
// flags are shown next to it, and rows with a "bad" flag are ranked below clean rows when the board is sorted by net yield (see rankRows).
import type { Candle } from "./coingecko";
import { CANDLE_SEC, MAX_RETURN_GAP_SEC, MIN_RETURNS_PER_OFFSET, ROBUST_SAMPLE_SEC, SECONDS_PER_YEAR } from "./lvr";
import { usd } from "./format";

/**
 * Every threshold lives here, in one place. "warn" = look at this before relying on the row; "bad" = the row is ranked last when sorting by net yield.
 * The numbers are the ones fixed by the judge review (fix 5); `OUTLIER_BAD_RATIO` and the turnover/volume "bad" levels are this project's own choice.
 */
export const DQ = {
  /** (a) Age of the newest 5m candle's CLOSE, seconds. CoinGecko omits intervals without trades, so a thin pool can also look stale because it did not trade. */
  STALE_WARN_SEC: 30 * 60,
  STALE_BAD_SEC: 2 * 3600,
  /** (b) |CoinGecko pool price / on-chain price - 1|, basis points. */
  PRICE_GAP_WARN_BPS: 50,
  PRICE_GAP_BAD_BPS: 200,
  /** (c) |sum of the 5m candles over the last 24h (USD) / CoinGecko h24 volume - 1|. */
  VOLUME_MISMATCH_WARN: 0.15,
  VOLUME_MISMATCH_BAD: 0.4,
  /** (d) 24h volume / TVL (wash trading or a very thin pool), and an absolute TVL floor (USD, warn only). */
  TURNOVER_WARN: 5,
  TURNOVER_BAD: 10,
  LOW_TVL_WARN_USD: 25_000,
  /** (e) Fraction of the pooled 30m returns trimmed (largest |r| first, at least one return), and how much the trim may move sigma: sigma_full / sigma_trimmed - 1. */
  OUTLIER_TRIM_FRACTION: 0.001,
  OUTLIER_WARN_RATIO: 0.15,
  OUTLIER_BAD_RATIO: 0.4,
  /** (f) Share of the 288 five-minute intervals of the last 24h that have a candle (warn below this). */
  COVERAGE_WARN: 0.9,
  INTERVALS_24H: 288,
  /** CoinGecko needs about this long to index a just-closed 5m candle (equals INDEXING_LAG_SEC in candles5m.ts, asserted by a test; not imported so this file stays client-safe). */
  INDEXING_LAG_SEC: 120,
} as const;

export type DqSeverity = "warn" | "bad";
export type DqKey = "stale-candles" | "price-gap" | "volume-mismatch" | "turnover" | "low-tvl" | "sigma-outliers" | "coverage";
export type DqFlag = { key: DqKey; label: string; severity: DqSeverity; reason: string; values: Record<string, number | string | null> };

export type SigmaOutliers = {
  returns: number; // pooled 30m returns used for sigma (overlapping offsets)
  trimmed: number; // how many of the largest |r| were removed (>= 1)
  sigmaFull: number; // all returns: equals the headline robust sigma
  sigmaTrimmed: number; // without the `trimmed` largest |r| (their elapsed time is dropped with them)
  ratio: number | null; // sigmaFull / sigmaTrimmed - 1
  largest: { absLogReturn: number; toSec: number; dtSec: number }[]; // the trimmed returns, largest first
};

export type DataQuality = {
  asOf: string;
  worst: "ok" | DqSeverity;
  flags: DqFlag[];
  metrics: {
    newestCandleAgeSec: number | null;
    priceGapBps: number | null;
    candleVolumeUsd24h: number | null;
    coingeckoVolumeUsd24h: number;
    volumeMismatch: number | null; // |candle sum / h24 - 1|; null when it cannot be computed
    turnover: number | null;
    tvlUsd: number;
    candlesIn24h: number;
    coverage24h: number;
    outliers: SigmaOutliers;
  };
};

// ---------- (e) sigma with and without the largest returns ----------
type Ret = { r: number; dt: number; toSec: number };

/** The pooled returns behind the robust sigma. Same construction as subsampledSigma (lvr.ts): one grid per 5m offset, a return only between consecutive existing grid points. */
export function pooledReturns(candles: Candle[], sampleSec = ROBUST_SAMPLE_SEC, baseSec = CANDLE_SEC, maxGapSec = MAX_RETURN_GAP_SEC): { returns: Ret[]; offsets: number } {
  const byResidue = new Map<number, [number, number][]>();
  for (const c of candles) {
    if (!(c.c > 0)) continue;
    const tc = c.t + baseSec;
    const res = tc % sampleSec;
    let arr = byResidue.get(res);
    if (!arr) byResidue.set(res, (arr = []));
    arr.push([tc, c.c]);
  }
  const returns: Ret[] = [];
  for (const arr of byResidue.values()) {
    arr.sort((x, y) => x[0] - y[0]);
    for (let i = 1; i < arr.length; i++) {
      const dt = arr[i][0] - arr[i - 1][0];
      if (dt <= 0 || dt > maxGapSec) continue;
      returns.push({ r: Math.log(arr[i][1] / arr[i - 1][1]), dt, toSec: arr[i][0] });
    }
  }
  return { returns, offsets: Math.max(1, Math.round(sampleSec / baseSec)) };
}

const sigmaOf = (sumSq: number, secs: number, n: number, offsets: number) => (secs > 0 && n / offsets >= MIN_RETURNS_PER_OFFSET ? Math.sqrt((sumSq / secs) * SECONDS_PER_YEAR) : NaN);

/** Robust sigma with all returns and without the largest |r| (top OUTLIER_TRIM_FRACTION, at least one). Trimmed returns lose their elapsed time too: missing data is never filled. */
export function sigmaOutliers(candles: Candle[], trimFraction: number = DQ.OUTLIER_TRIM_FRACTION): SigmaOutliers {
  const { returns, offsets } = pooledReturns(candles);
  const n = returns.length;
  const k = Math.min(n, Math.max(1, Math.floor(trimFraction * n)));
  let sumSq = 0;
  let secs = 0;
  for (const x of returns) {
    sumSq += x.r * x.r;
    secs += x.dt;
  }
  const sorted = [...returns].sort((a, b) => Math.abs(b.r) - Math.abs(a.r));
  const top = sorted.slice(0, k);
  let tSq = sumSq;
  let tSecs = secs;
  for (const x of top) {
    tSq -= x.r * x.r;
    tSecs -= x.dt;
  }
  const full = sigmaOf(sumSq, secs, n, offsets);
  const trimmed = n > k ? sigmaOf(Math.max(0, tSq), tSecs, n - k, offsets) : NaN;
  return {
    returns: n,
    trimmed: k,
    sigmaFull: full,
    sigmaTrimmed: trimmed,
    ratio: Number.isFinite(full) && Number.isFinite(trimmed) && trimmed > 0 ? full / trimmed - 1 : null,
    largest: top.slice(0, 5).map((x) => ({ absLogReturn: Math.abs(x.r), toSec: x.toSec, dtSec: x.dt })),
  };
}

// ---------- the flags ----------
export type DqInputs = {
  c5: Candle[];
  nowSec: number; // the read time of the core these numbers come from
  coingeckoPoolPrice: number; // quote per base, CoinGecko pool attribute
  onchainPrice: number; // quote per base, from sqrtPrice
  volume24hUsd: number; // CoinGecko pool volume_usd.h24
  tvlUsd: number; // CoinGecko reserve_in_usd
  quoteUsd: number;
};

const sev = (x: number, warn: number, bad: number): DqSeverity | null => (x > bad ? "bad" : x > warn ? "warn" : null);
const dur = (s: number) => (s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

export function computeDataQuality(i: DqInputs): DataQuality {
  const flags: DqFlag[] = [];
  const add = (key: DqKey, label: string, severity: DqSeverity, reason: string, values: DqFlag["values"]) => flags.push({ key, label, severity, reason, values });

  // (a) stale candles
  const newest = i.c5.length ? i.c5[i.c5.length - 1].t : null;
  const age = newest === null ? null : Math.max(0, i.nowSec - (newest + CANDLE_SEC));
  if (age === null) add("stale-candles", "stale", "bad", "no 5-minute candles at all for this pool", { newestCandleAgeSec: null });
  else {
    const s = sev(age, DQ.STALE_WARN_SEC, DQ.STALE_BAD_SEC);
    if (s) add("stale-candles", "stale", s, `newest 5m candle closed ${dur(age)} ago (warn above ${dur(DQ.STALE_WARN_SEC)}, bad above ${dur(DQ.STALE_BAD_SEC)}); no trades since, or the CoinGecko candle feed lags`, { newestCandleAgeSec: age, newestCandleCloseUtc: new Date((newest! + CANDLE_SEC) * 1000).toISOString() });
  }

  // (b) price gap between CoinGecko's pool price and the on-chain price
  let gapBps: number | null = null;
  if (i.coingeckoPoolPrice > 0 && i.onchainPrice > 0) {
    gapBps = Math.abs(i.coingeckoPoolPrice / i.onchainPrice - 1) * 10_000;
    const s = sev(gapBps, DQ.PRICE_GAP_WARN_BPS, DQ.PRICE_GAP_BAD_BPS);
    if (s) add("price-gap", "price gap", s, `CoinGecko pool price ${i.coingeckoPoolPrice.toPrecision(6)} vs on-chain ${i.onchainPrice.toPrecision(6)}: ${gapBps.toFixed(0)} bps apart (warn above ${DQ.PRICE_GAP_WARN_BPS}, bad above ${DQ.PRICE_GAP_BAD_BPS})`, { gapBps, coingeckoPoolPrice: i.coingeckoPoolPrice, onchainPrice: i.onchainPrice });
  } else add("price-gap", "price gap", "warn", "CoinGecko pool price or on-chain price unavailable, gap not computable", { coingeckoPoolPrice: i.coingeckoPoolPrice, onchainPrice: i.onchainPrice });

  // (c) h24 volume vs the sum of the 5m candles over the same 24h
  const start = i.nowSec - 86400;
  const last24 = i.c5.filter((c) => c.t >= start);
  const candleQuote = last24.reduce((a, c) => a + c.v, 0);
  const candleUsd = i.quoteUsd > 0 ? candleQuote * i.quoteUsd : null;
  let mismatch: number | null = null;
  if (candleUsd === null) add("volume-mismatch", "volume", "warn", "quote token USD price unavailable: candle volume cannot be compared with the CoinGecko h24 volume", { candleVolumeUsd24h: null, coingeckoVolumeUsd24h: i.volume24hUsd });
  else {
    mismatch = i.volume24hUsd > 0 ? Math.abs(candleUsd / i.volume24hUsd - 1) : candleUsd > 0 ? Infinity : 0;
    const s = sev(mismatch, DQ.VOLUME_MISMATCH_WARN, DQ.VOLUME_MISMATCH_BAD);
    if (s) add("volume-mismatch", "volume", s, `CoinGecko h24 volume ${usd(i.volume24hUsd)} vs ${usd(candleUsd)} summed from ${last24.length} five-minute candles of the same 24h: ${Number.isFinite(mismatch) ? `${(mismatch * 100).toFixed(0)}% apart` : "h24 is zero"} (warn above ${DQ.VOLUME_MISMATCH_WARN * 100}%, bad above ${DQ.VOLUME_MISMATCH_BAD * 100}%)`, { candleVolumeUsd24h: candleUsd, coingeckoVolumeUsd24h: i.volume24hUsd, mismatch: Number.isFinite(mismatch) ? mismatch : null });
  }

  // (d) turnover and TVL floor
  let turnover: number | null = null;
  if (!(i.tvlUsd > 0)) add("turnover", "turnover", "bad", "TVL is zero or missing: turnover not computable", { tvlUsd: i.tvlUsd });
  else {
    turnover = i.volume24hUsd / i.tvlUsd;
    const s = sev(turnover, DQ.TURNOVER_WARN, DQ.TURNOVER_BAD);
    if (s) add("turnover", "turnover", s, `24h volume ${usd(i.volume24hUsd)} is ${turnover.toFixed(1)}× TVL ${usd(i.tvlUsd)} (warn above ${DQ.TURNOVER_WARN}×, bad above ${DQ.TURNOVER_BAD}×): a thin pool, a few large trades, or wash trading`, { turnover, volumeUsd: i.volume24hUsd, tvlUsd: i.tvlUsd });
    if (i.tvlUsd < DQ.LOW_TVL_WARN_USD) add("low-tvl", "low TVL", "warn", `TVL ${usd(i.tvlUsd)} is below ${usd(DQ.LOW_TVL_WARN_USD)}: small deposits move the pool and yields are noisy`, { tvlUsd: i.tvlUsd });
  }

  // (e) return outliers
  const outliers = sigmaOutliers(i.c5);
  if (outliers.ratio !== null) {
    const s = sev(outliers.ratio, DQ.OUTLIER_WARN_RATIO, DQ.OUTLIER_BAD_RATIO);
    if (s) add("sigma-outliers", "σ outliers", s, `σ is driven by a few extreme returns: ${(outliers.sigmaFull * 100).toFixed(1)}% with all ${outliers.returns} returns vs ${(outliers.sigmaTrimmed * 100).toFixed(1)}% without the ${outliers.trimmed} largest (+${(outliers.ratio * 100).toFixed(0)}%; warn above ${DQ.OUTLIER_WARN_RATIO * 100}%, bad above ${DQ.OUTLIER_BAD_RATIO * 100}%). The headline σ is unchanged`, { sigmaFull: outliers.sigmaFull, sigmaTrimmed: outliers.sigmaTrimmed, trimmed: outliers.trimmed, returns: outliers.returns, ratio: outliers.ratio });
  }

  // (f) coverage: complete 5m intervals of the last 24h (ending at the last interval CoinGecko has had time to index) that have a candle
  const endSlot = Math.floor((i.nowSec - DQ.INDEXING_LAG_SEC) / CANDLE_SEC) * CANDLE_SEC;
  const startSlot = endSlot - DQ.INTERVALS_24H * CANDLE_SEC;
  const slots = new Set<number>();
  for (const c of i.c5) if (c.t >= startSlot && c.t < endSlot) slots.add(c.t);
  const coverage = slots.size / DQ.INTERVALS_24H;
  if (coverage < DQ.COVERAGE_WARN) add("coverage", "coverage", "warn", `only ${(coverage * 100).toFixed(0)}% of the ${DQ.INTERVALS_24H} five-minute intervals of the last 24h have a candle (${slots.size}; warn below ${DQ.COVERAGE_WARN * 100}%): no candle means no trades or missing data; σ uses real elapsed time, gaps are never filled`, { intervalsWithCandle: slots.size, intervals: DQ.INTERVALS_24H, coverage });

  const worst = flags.some((f) => f.severity === "bad") ? "bad" : flags.length ? "warn" : "ok";
  return {
    asOf: new Date(i.nowSec * 1000).toISOString(),
    worst,
    flags,
    metrics: { newestCandleAgeSec: age, priceGapBps: gapBps, candleVolumeUsd24h: candleUsd, coingeckoVolumeUsd24h: i.volume24hUsd, volumeMismatch: mismatch !== null && Number.isFinite(mismatch) ? mismatch : null, turnover, tvlUsd: i.tvlUsd, candlesIn24h: last24.length, coverage24h: coverage, outliers },
  };
}

// ---------- ranking and health summary ----------
export const hasBadFlag = (dq: Pick<DataQuality, "worst"> | null | undefined) => dq?.worst === "bad";

/**
 * Board order by net yield: rows with a "bad" flag go below every other row, then rows without a finite number, then net yield high to low.
 * Used ONLY for the net-yield sort; the other sorts ignore data quality, and no row is ever hidden.
 */
export function rankRows<T>(rows: T[], net: (t: T) => number, dq: (t: T) => Pick<DataQuality, "worst"> | null | undefined): T[] {
  const k = (t: T) => ({ bad: hasBadFlag(dq(t)) ? 1 : 0, nan: Number.isFinite(net(t)) ? 0 : 1, net: net(t) });
  return [...rows].sort((a, b) => {
    const x = k(a);
    const y = k(b);
    return x.bad - y.bad || x.nan - y.nan || (x.nan ? 0 : y.net - x.net);
  });
}

export type DqSummary = { pools: number; withBad: number; withWarn: number; clean: number; byPool: { name: string; worst: DataQuality["worst"]; flags: DqKey[] }[] };
export function dqSummary(pools: { name: string; dataQuality?: DataQuality | null }[]): DqSummary {
  const byPool = pools.map((p) => ({ name: p.name, worst: p.dataQuality?.worst ?? ("ok" as const), flags: (p.dataQuality?.flags ?? []).map((f) => f.key) }));
  return { pools: pools.length, withBad: byPool.filter((p) => p.worst === "bad").length, withWarn: byPool.filter((p) => p.worst === "warn").length, clean: byPool.filter((p) => p.worst === "ok").length, byPool };
}
