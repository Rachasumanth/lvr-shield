import { getPool, getPoolOhlcv, type CgPoolResponse, type Candle } from "./coingecko";
import { candlesFetchedAtSec, getCandles5m, INDEXING_LAG_SEC } from "./candles5m";
import { fetchWhirlpool, priceFromSqrtX64, priceFromTick, alignTick, tickFromPrice, adaptiveFeeRateFromOracle, adaptiveFeeNext, FEE_RATE_HARD_LIMIT, type OracleState, type WhirlpoolState } from "./orca";
import { fetchOrcaStats, resolveEffectiveFee, type FeeEffective } from "./adaptiveFee";
import { computeFeeCheck, type FeeCheck } from "./feeGrowth";
import { getSamples } from "./stateStore";
import { recordFromWhirlpool } from "./sampler";
import { loadLiquidity, LEFF_ASSUMPTION, type LiquiditySnapshot } from "./liquidity";
import { referenceSeries, referenceSnapshot } from "./reference";
import { divergenceBps, divergenceSeries, replayDowntime, seriesSigma, sigmaByRegime, sigmaSet, simulateDowntime, summarizeDivergence, yieldModel, lvrRatePerYear, valuePerL, CANDLE_SEC, ROBUST_ESTIMATOR, type ReplayResult, type RegimeKey, type RegimeSigma, type SigmaSet, type YieldResult } from "./lvr";
import { regimeYieldTable, type RegimeYieldTable } from "./regimeYield";
import { computeDataQuality, type DataQuality } from "./dataQuality";
import { mcPaths } from "./params";
import { SIZE_OPTIONS, sizedYield, type SizedYield } from "./sizing";
import { usRegime } from "./regime";
import { cached } from "./cache";
import { TTL } from "./config";
import type { PoolCfg } from "./pools";

export const LOOKBACK_DAYS = 7;
export const SIGMA_CANDLE = "5m";
export const REPLAY_LOOKBACK_DAYS = 90; // 1h candles for the downtime replay
export const DEFAULT_RANGE_PCT = 10; // default hypothetical position: +/-10% around P
export const DEFAULT_HORIZON_DAYS = 7;
export const MIN_DIVERGENCE_SAMPLES = 24; // 24h of 5m samples would be ~288; below 24 the mean is not reported

export type Orientation = {
  /** Convert an Orca-orientation price (B per A) into CoinGecko orientation (quote per base). */
  P: (orcaPrice: number) => number;
  tick: (cgPrice: number) => number; // Orca tick index for a CG-orientation price
};

export function orientationFor(cfg: PoolCfg, decA: number, decB: number): Orientation {
  return {
    P: (p) => (cfg.flipped ? 1 / p : p),
    tick: (price) => tickFromPrice(cfg.flipped ? 1 / price : price, decA, decB),
  };
}

export type RangeSpec = { lo: number; hi: number }; // CG-orientation prices

export type Snapshot = {
  address: string;
  name: string;
  category: PoolCfg["category"];
  base: PoolCfg["base"];
  quote: PoolCfg["quote"];
  asOf: string;
  // ---- [MEASURED] ----
  measured: {
    tvlUsd: number;
    volume24hUsd: number;
    feeTierPct: number; // from onchain feeRate. For an adaptive pool this is the BASE fee only (see `fee`)
    feeTierSource: string;
    /** [MEASURED] on-chain fee structure: static vs adaptive, base fee, and for adaptive pools the Oracle's current adaptive component. */
    fee: FeeStructure;
    onchainPrice: number; // quote per base, from sqrtPrice
    coingeckoPoolPrice: number;
    referencePrice: number | null;
    referenceLabel: string;
    divergenceNowBps: number | null; // pool (onchain) vs CoinGecko global reference
    divergence24h: Divergence24h;
    divergenceByRegime?: Record<string, ReturnType<typeof summarizeDivergence>>;
    priceChange24hPct: number;
    activeTick: number;
    tickSpacing: number;
    slot: number;
  };
  // ---- [MODEL ESTIMATE] ----
  model: {
    sigma: number; // annualized ROBUST sigma (subsampled realized variance); NaN/null = insufficient data
    sigmaCandles: number;
    sigmaInfo: SigmaSet;
    sigmaByRegime?: Record<RegimeKey, RegimeSigma>;
    regimeYield?: RegimeYieldTable;
    range: { lo: number; hi: number; tickLower: number; tickUpper: number; pct: number };
    liquidity: LiquiditySummary; // L_now (one tick) vs L_eff (volume-weighted over the traded ticks); fees use L_eff
    /** The fee rate the model uses (f_eff): the base fee for static pools; for adaptive pools the effective fee and where it came from. */
    fee: FeeEffective;
    /** Fee APR / LVR / net yield of an INFINITESIMAL position (the pool's L_eff is not diluted). Sized yields: see `sizeTable`. */
    yield: YieldResult;
    /** The same range at the board's deposit sizes (SIZE_OPTIONS): fee share ell / (L_eff + ell), dilution, fee APR, net yield. Pure math on this snapshot's inputs. */
    sizeTable: SizedYield[];
    /** Same inputs with the BASE fee only (what the board showed before adaptive fees were modeled); equals `yield` for static pools. */
    yieldAtBaseFee: YieldResult;
    lvrQuotePerDayActive: number; // sigma^2 * L * sqrt(P) / 4, per day, whole active liquidity
    lvrUsdPerDayActive: number;
    breakevenVolumeUsdPerDay: number; // volume at which net yield = 0 at the current sigma (range independent)
    downtime: {
      simulatedOutOfRange: number; // Monte Carlo at the current robust sigma
      horizonDays: number;
      sigmaUsed: number;
      replay: ReplayResult | null;
      // diagnostic: sigma realized over the whole replay window (1h closes) and the Monte Carlo at that sigma. If it differs a lot from sigmaUsed,
      // volatility today is not typical of the replay window, which explains a gap between "simulated" and "replayed".
      replaySigma: number | null;
      simulatedAtReplaySigma: number | null;
    };
  };
  /** Staleness and consistency guards for this pool's inputs (named flags with severity, reason and numbers). */
  dataQuality: DataQuality;
  /** Fee check: [MEASURED] on-chain fee-growth delta vs [MODEL ESTIMATE] base fee x volume / L_eff over the same trailing window. */
  feeCheck: FeeCheckView;
  inspection: Inspection;
};

export type FeeCheckView = FeeCheck & { realizedAprInRange: number | null; modeledAprInRange: number | null };

export type AdaptiveNow = {
  oracle: string;
  volatilityAccumulator: number; // stored on-chain, as of the most recent swap
  maxVolatilityAccumulator: number;
  controlFactor: number;
  tickGroupSize: number;
  filterPeriodSec: number;
  decayPeriodSec: number;
  referenceAgeSec: number | null; // seconds since the Oracle's last reference update, at the read time
  /** Accumulator a swap at the read time would start from (after Orca's reference update: decay / reset), and which rule applied. */
  nextAccumulator: number;
  nextBranch: "high-frequency" | "decay" | "reset" | "reference-expired";
  adaptiveFeeRate: number; // fraction: the adaptive component a swap at the read time would pay if it stays in the current tick group
  totalFeeRate: number; // fraction: base + adaptive, capped at the program's hard limit
  adaptiveFeeRateAtLastSwap: number; // fraction: the same formula on the stored accumulator (no decay applied)
  readAt: string;
};
export type FeeStructure = {
  adaptive: boolean;
  feeTierIndexSeed: number;
  tickSpacing: number;
  baseFeePct: number;
  protocolFeePct: number;
  current: AdaptiveNow | null;
};

/** The serializable part of the shared liquidity snapshot (no per-candle series, no raw account). */
export type LiquiditySummary = Omit<LiquiditySnapshot, "wp" | "candlesL" | "oracle"> & { assumption: string; poolVolume24hQuote: number };

export type Divergence24h = ReturnType<typeof summarizeDivergence> & { sufficient: boolean; minSamples: number };

export type Inspection = {
  formula: string;
  units: string;
  P: number;
  PorcaOrientation: number;
  sqrtPriceX64: string;
  Lactive_raw: string;
  Lactive_real: number; // one-tick L at asOf (shown; not used for the headline fee side, see assumptions)
  Lfee_real: number; // L_eff used for the fee side (NaN = insufficient liquidity data)
  activeTick: number;
  tickSpacing: number;
  activeTickBounds: { lower: number; upper: number; priceLower: number; priceUpper: number };
  positionTickBounds: { lower: number; upper: number };
  lookback: { days: number; candle: string; from: string | null; to: string | null; candles: number };
  sigmaAnnualized: number; // = sigma.robust
  sigma: SigmaSet;
  lpFeeRate: number; // f_eff x (1 - protocol share): the LP fee the model uses
  breakevenVolumeQuotePerYear: number;
  quoteUsd: number;
  feeRate: number; // f_eff (fraction): the fee rate the model uses; equals baseFeeRate for static pools
  baseFeeRate: number; // static feeRate of the Whirlpool account (fraction)
  protocolFeeRatePct: number;
  volumeQuotePerYear: number;
  flipped: boolean;
  assumptions: string[];
  coingeckoFields: Record<string, unknown>;
  referenceFields: Record<string, unknown>;
};

function round(x: number, d = 8) {
  return Number.isFinite(x) ? +x.toPrecision(d) : x;
}

export function defaultRange(P: number, pct = DEFAULT_RANGE_PCT): RangeSpec {
  return { lo: P * (1 - pct / 100), hi: P * (1 + pct / 100) };
}

/** Snap a CG-orientation range to Orca tick bounds and return the snapped prices (CG orientation). */
export function snapRange(cfg: PoolCfg, wp: WhirlpoolState, r: RangeSpec) {
  const o = orientationFor(cfg, wp.decimalsA, wp.decimalsB);
  const t1 = o.tick(r.lo);
  const t2 = o.tick(r.hi);
  const lower = alignTick(Math.min(t1, t2), wp.tickSpacing, "down");
  let upper = alignTick(Math.max(t1, t2), wp.tickSpacing, "up");
  if (upper <= lower) upper = lower + wp.tickSpacing;
  const pA = priceFromTick(lower, wp.decimalsA, wp.decimalsB);
  const pB = priceFromTick(upper, wp.decimalsA, wp.decimalsB);
  const lo = Math.min(o.P(pA), o.P(pB));
  const hi = Math.max(o.P(pA), o.P(pB));
  return { tickLower: lower, tickUpper: upper, lo, hi };
}

export type SnapshotOpts = { range?: RangeSpec; horizonDays?: number; full?: boolean; paths?: number };

/** Pool-vs-reference divergence over the last 24h. Reference series are cached per coin id, so pools sharing a coin share the fetch. */
export function divergence24h(c5: Candle[], ref1d: [number, number][]): Divergence24h {
  const last24 = c5.filter((c) => c.t * 1000 >= Date.now() - 24 * 3600_000);
  const s = summarizeDivergence(divergenceSeries(last24, ref1d, 10 * 60_000, CANDLE_SEC));
  const sufficient = s.n >= MIN_DIVERGENCE_SAMPLES;
  return sufficient ? { ...s, sufficient, minSamples: MIN_DIVERGENCE_SAMPLES } : { n: s.n, meanAbsBps: NaN, p95AbsBps: NaN, meanBps: NaN, sufficient, minSamples: MIN_DIVERGENCE_SAMPLES };
}

/**
 * One shared snapshot per pool for TTL.core: CoinGecko pool stats, the 5m candles, and the on-chain state with the tick arrays (L_now, L_eff, slot).
 * The board, the pool page and the planner all build from the same object, so for the same cached core their numbers are identical.
 */
export type Core = { asOf: string; pool: CgPoolResponse; c5: Candle[]; liq: LiquiditySnapshot; fee: FeeEffective; feeCheck: FeeCheck; adaptiveNow: AdaptiveNow | null };

export function adaptiveNow(oracle: OracleState | null | undefined, baseFeeRate: number, tickCurrent: number, readAtMs: number): AdaptiveNow | null {
  if (!oracle) return null;
  const next = adaptiveFeeNext(oracle, tickCurrent, Math.floor(readAtMs / 1000));
  return {
    oracle: oracle.address,
    volatilityAccumulator: oracle.volatilityAccumulator,
    maxVolatilityAccumulator: oracle.maxVolatilityAccumulator,
    controlFactor: oracle.controlFactor,
    tickGroupSize: oracle.tickGroupSize,
    filterPeriodSec: oracle.filterPeriod,
    decayPeriodSec: oracle.decayPeriod,
    referenceAgeSec: oracle.lastReferenceUpdateTimestamp > 0 ? Math.max(0, Math.round(readAtMs / 1000 - oracle.lastReferenceUpdateTimestamp)) : null,
    nextAccumulator: next.accumulator,
    nextBranch: next.branch,
    adaptiveFeeRate: next.rateE6 / 1_000_000,
    totalFeeRate: Math.min(baseFeeRate * 1_000_000 + next.rateE6, FEE_RATE_HARD_LIMIT) / 1_000_000,
    adaptiveFeeRateAtLastSwap: adaptiveFeeRateFromOracle(oracle) / 1_000_000,
    readAt: new Date(readAtMs).toISOString(),
  };
}

export function getCore(cfg: PoolCfg, preloaded?: { pool?: CgPoolResponse }): Promise<Core> {
  return cached(`core:${cfg.address}`, TTL.core, async () => {
    const [pool, c5, spacing] = await Promise.all([
      preloaded?.pool ?? getPool(cfg.address),
      getCandles5m(cfg.address, LOOKBACK_DAYS), // incremental: one call per refresh after the first full fetch
      cfg.tickSpacing ?? fetchWhirlpool(cfg.address).then((w) => w.tickSpacing),
    ]);
    const decA = cfg.flipped ? cfg.quote.decimals : cfg.base.decimals;
    const decB = cfg.flipped ? cfg.base.decimals : cfg.quote.decimals;
    const liq = await loadLiquidity({ address: cfg.address, tickSpacing: spacing, decA, decB, flipped: cfg.flipped, c5 });
    // Persist this read's fee-growth counters, then compare the chain's realized fee per L with the modeled one over the trailing window.
    const nowMs = Date.now();
    const c5At = candlesFetchedAtSec(cfg.address, LOOKBACK_DAYS);
    recordFromWhirlpool(cfg.address, liq.wp, nowMs);
    const baseFee = liq.wp.feeRate / 1_000_000;
    const lpFeeBase = baseFee * (1 - liq.wp.protocolFeeRate / 10_000);
    const feeCheck = computeFeeCheck({ samples: getSamples(cfg.address), nowMs, c5, Leff: liq.status === "ok" ? liq.Leff : NaN, lpFeeBase, orient: { decA, decB, flipped: cfg.flipped }, completeBeforeSec: c5At == null ? null : Math.floor((c5At - INDEXING_LAG_SEC) / 300) * 300 });
    const orca = liq.wp.adaptive ? await fetchOrcaStats(cfg.address) : null;
    const fee = resolveEffectiveFee({ adaptive: !!liq.wp.adaptive, baseFeeRate: baseFee, check: feeCheck, orca });
    return { asOf: liq.asOf, pool, c5, liq, fee, feeCheck, adaptiveNow: adaptiveNow(liq.oracle, baseFee, liq.wp.tickCurrentIndex, Date.parse(liq.asOf)) };
  });
}

export function liquiditySummary(liq: LiquiditySnapshot, poolVolume24hQuote: number): LiquiditySummary {
  const { wp: _wp, candlesL: _c, oracle: _o, ...rest } = liq;
  void _wp;
  void _c;
  void _o;
  return { ...rest, assumption: LEFF_ASSUMPTION, poolVolume24hQuote };
}

/** Reference series with a long TTL (see TTL.refSeries*): the underlying CoinGecko charts are the biggest single credit item of a board build. */
const refSeries = (spec: Parameters<typeof referenceSeries>[0], days: number) => cached(`refser:${days}:${spec.rwaId ?? spec.baseCoinId}/${spec.quoteCoinId}`, days >= 7 ? TTL.refSeries7d : TTL.refSeries1d, () => referenceSeries(spec, days));

export async function buildSnapshot(cfg: PoolCfg, opts: SnapshotOpts = {}, preloaded?: { pool?: CgPoolResponse }): Promise<Snapshot> {
  const full = opts.full ?? true;
  const horizonDays = opts.horizonDays ?? DEFAULT_HORIZON_DAYS;
  const spec = { baseCoinId: cfg.base.cgCoinId, quoteCoinId: cfg.quote.cgCoinId, rwaId: cfg.rwaId ?? undefined };

  const [core, ref, ref7d, ref1d, c1h] = await Promise.all([
    getCore(cfg, preloaded),
    referenceSnapshot(spec),
    refSeries(spec, LOOKBACK_DAYS).catch(() => null), // hourly granularity at 7d
    refSeries(spec, 1).catch(() => null), // 5-minute granularity at 1d
    full ? getPoolOhlcv(cfg.address, { timeframe: "hour", aggregate: 1, lookbackDays: REPLAY_LOOKBACK_DAYS }) : Promise.resolve(null),
  ]);
  const { pool, c5, liq } = core;
  const wp = liq.wp; // read in the same RPC call (same slot) as the tick arrays behind L_eff
  const a = pool.data.attributes;
  const o = orientationFor(cfg, wp.decimalsA, wp.decimalsB);
  const pOrca = priceFromSqrtX64(wp.sqrtPriceX64, wp.decimalsA, wp.decimalsB);
  const P = o.P(pOrca);
  const L = liq.Lnow; // one-tick L: display and the "whole active liquidity" LVR figure only
  const Lfee = liq.status === "ok" ? liq.Leff : NaN; // fee side: effective liquidity (NaN = insufficient liquidity data)
  const baseFeeRate = wp.feeRate / 1_000_000;
  const fee = core.fee; // static pools: the base fee. Adaptive pools: the effective fee (on-chain window, else Orca 24h, else base flagged as a lower bound)
  const feeRate = fee.effectiveFeeRate;
  const quoteUsd = Number(a.quote_token_price_usd);
  const vol24 = Number(a.volume_usd.h24);
  const tvl = Number(a.reserve_in_usd);

  // Volatility: noise-robust subsampled realized variance on the 5m candles (the sigma the board and model use),
  // reported next to the noisy naive 5m sigma and the CoinGecko reference-series sigma over the same window.
  const lo = c5[0]?.t;
  const hi = c5[c5.length - 1]?.t;
  const windowSec = lo !== undefined && hi !== undefined ? { from: lo, to: hi + CANDLE_SEC } : undefined;
  const sig = sigmaSet(c5, ref7d, windowSec);
  const sigma = sig.robust;

  // range
  const requested = opts.range ?? defaultRange(P);
  const snapped = snapRange(cfg, wp, requested);
  const volumeQuotePerYear = quoteUsd > 0 ? (vol24 / quoteUsd) * 365 : NaN;
  const yin = { P, Pa: snapped.lo, Pb: snapped.hi, Lactive: L, Lfee, sigma, feeRate, protocolFeeRate: wp.protocolFeeRate, volumeQuotePerYear, quoteUsd };
  const y = yieldModel(yin);
  const yBase = fee.adaptive ? yieldModel({ ...yin, feeRate: baseFeeRate }) : y;
  const lvrQuoteYear = lvrRatePerYear(sigma, L, P);
  const pct = ((snapped.hi - snapped.lo) / 2 / P) * 100;
  // Monte Carlo and replay share the same horizon, the same range (as ratios of the entry price) and the same robust sigma.
  const paths = opts.paths ?? mcPaths(horizonDays); // 600 for horizons up to 10 days, fewer for long ones (bounded work per request)
  const sim = simulateDowntime(P, snapped.lo, snapped.hi, sigma, horizonDays, paths, 11);
  const replay = c1h ? replayDowntime(c1h, snapped.lo / P, snapped.hi / P, horizonDays * 86400, { toSec: Math.floor(Date.now() / 1000) }) : null;

  const replaySig = c1h ? seriesSigma(c1h.map((k) => [(k.t + 3600) * 1000, k.c] as [number, number]), undefined, undefined, 2 * 3600) : null;
  const replaySigma = replaySig && Number.isFinite(replaySig.sigma) ? replaySig.sigma : null;
  const simAtReplay = replaySigma !== null ? simulateDowntime(P, snapped.lo, snapped.hi, replaySigma, horizonDays, paths, 11).outOfRangeFraction : null;

  // divergence (measured): pool vs CoinGecko global reference; always computed so the board can show it
  const div24 = ref1d ? divergence24h(c5, ref1d) : { ...summarizeDivergence([]), sufficient: false, minSamples: MIN_DIVERGENCE_SAMPLES };
  let divByRegime: Record<string, ReturnType<typeof summarizeDivergence>> | undefined;
  let sigReg: Snapshot["model"]["sigmaByRegime"];
  let regimeYield: RegimeYieldTable | undefined;
  if (full && cfg.category === "tokenized-stock") {
    if (ref7d) {
      const ds = divergenceSeries(c5, ref7d, 30 * 60_000, CANDLE_SEC);
      const by: Record<string, { t: number; bps: number }[]> = { "us-market-hours": [], "off-hours": [], weekend: [] };
      for (const d of ds) by[usRegime(d.t)].push(d);
      divByRegime = Object.fromEntries(Object.entries(by).map(([k, v]) => [k, summarizeDivergence(v)]));
    }
    sigReg = sigmaByRegime(c5);
    if (windowSec) {
      const created = Date.parse(a.pool_created_at) / 1000;
      const winStart = Math.max(Number.isFinite(created) ? created : 0, Math.floor(Date.now() / 1000) - LOOKBACK_DAYS * 86400);
      regimeYield = regimeYieldTable(c5, { fromSec: winStart, toSec: Math.floor(Date.now() / 1000) }, { P, Pa: snapped.lo, Pb: snapped.hi, L, feeRate, protocolFeeRate: wp.protocolFeeRate, quoteUsd, fee }, liq);
    }
  }
  const divNow = ref.price ? divergenceBps(P, ref.price) : null;
  const dataQuality = computeDataQuality({ c5, nowSec: Date.parse(core.asOf) / 1000, coingeckoPoolPrice: Number(a.base_token_price_quote_token), onchainPrice: P, volume24hUsd: vol24, tvlUsd: tvl, quoteUsd });

  const activeLower = Math.floor(wp.tickCurrentIndex / wp.tickSpacing) * wp.tickSpacing;
  const pL = priceFromTick(activeLower, wp.decimalsA, wp.decimalsB);
  const pU = priceFromTick(activeLower + wp.tickSpacing, wp.decimalsA, wp.decimalsB);
  const lpFeeRate = feeRate * (1 - wp.protocolFeeRate / 10_000);
  const vPerL = valuePerL(P, snapped.lo, snapped.hi);
  const check = core.feeCheck;
  const feeCheck: FeeCheckView = { ...check, realizedAprInRange: check.realized && vPerL > 0 ? check.realized.quotePerLPerYear / vPerL : null, modeledAprInRange: check.modeled && vPerL > 0 ? check.modeled.quotePerLPerYear / vPerL : null };

  const inspection: Inspection = {
    formula: "LVR rate = σ² · L · √P / 4 (quote units per year) while in range; 0 LVR and 0 fees while out of range",
    units: `P = ${cfg.quote.symbol} per ${cfg.base.symbol}; L in real units (L_raw / 10^((decA+decB)/2)); σ annualized`,
    P,
    PorcaOrientation: pOrca,
    sqrtPriceX64: wp.sqrtPriceX64.toString(),
    Lactive_raw: wp.liquidityRaw.toString(),
    Lactive_real: L,
    Lfee_real: Lfee,
    activeTick: wp.tickCurrentIndex,
    tickSpacing: wp.tickSpacing,
    activeTickBounds: { lower: activeLower, upper: activeLower + wp.tickSpacing, priceLower: o.P(pL), priceUpper: o.P(pU) },
    positionTickBounds: { lower: snapped.tickLower, upper: snapped.tickUpper },
    lookback: { days: LOOKBACK_DAYS, candle: SIGMA_CANDLE, from: lo ? new Date(lo * 1000).toISOString() : null, to: hi ? new Date(hi * 1000).toISOString() : null, candles: c5.length },
    sigmaAnnualized: sigma,
    sigma: sig,
    lpFeeRate,
    breakevenVolumeQuotePerYear: y.breakevenVolumeQuotePerYear,
    quoteUsd,
    feeRate,
    baseFeeRate,
    protocolFeeRatePct: wp.protocolFeeRate / 100,
    volumeQuotePerYear,
    flipped: cfg.flipped,
    assumptions: [
      "Zero-drift GBM; σ held constant over the horizon.",
      fee.adaptive
        ? `Fee rate: this is an Orca ADAPTIVE-fee pool (fee_tier_index_seed ${wp.feeTierIndexSeed} ≠ tick spacing ${wp.tickSpacing}). The account's feeRate (${(baseFeeRate * 100).toFixed(4)}%) is only the BASE fee; the model uses f_eff = ${(feeRate * 100).toFixed(4)}% (${fee.multiplier.toFixed(2)}× base) from: ${fee.sourceLabel}.${fee.lowerBound ? " The effective fee is unavailable, so fee APR, net yield and coverage are lower bounds." : ""}`
        : `Fee rate: static-fee pool (fee_tier_index_seed ${wp.feeTierIndexSeed} = tick spacing); the account's feeRate (${(baseFeeRate * 100).toFixed(4)}%) is the fee charged.`,
      "Fee income per unit liquidity = LP fee × 24h volume (quote units) × 365 ÷ L_eff. L_eff is the volume-weighted harmonic mean, over the last 24h of 5-minute candles, of the on-chain liquidity profile L(tick) across the ticks each candle traversed (low to high; volume assumed spread evenly over those ticks). The account's one-tick L (L_now) is shown for reference and is not used for the headline fee APR: it changes every time the price crosses an initialized tick. (Regime rows and sibling pools fall back to it, marked †, when their own data is too thin.)",
      `${LEFF_ASSUMPTION[0].toUpperCase()}${LEFF_ASSUMPTION.slice(1)} (tick arrays are read now; positions opened, closed or moved during the day are not seen).`,
      "L_eff is held constant over the horizon (no liquidity migration or competing LPs entering). LVR per unit of your own liquidity does not depend on pool liquidity.",
      `σ = ${ROBUST_ESTIMATOR}, computed from ${SIGMA_CANDLE} pool candles using real elapsed time. Missing candles are never filled: a return exists only between two grid points that both have a candle. The naive 5m σ is shown for transparency; pool microstructure noise biases it upward.`,
      "Net yield = Fee APR − Modeled LVR drag, on position value, while in range; out of range both are 0.",
      "Position size: a deposit D adds liquidity ell = (D ÷ quote USD) ÷ value-per-L(range) and earns the share ell ÷ (L_eff + ell) of the in-range fees, so fee per unit of your liquidity is lpFee × V ÷ (L_eff + ell) while LVR per unit stays σ² × √P ÷ 4. The headline fee APR, net yield and break-evens above are for an infinitesimal position; the size table and the board's size selector show the diluted figures. Assumes the pool's volume does not change when you deposit and that your liquidity sits on the ticks that traded.",
      "Range width: for an infinitesimal position it scales fee APR and LVR drag by the same factor, so it changes the size of net yield, not its sign. For a finite deposit it does not: ell per dollar grows as the range narrows, so a narrower range dilutes the fee more (the planner shows fee ÷ LVR at three widths for the chosen size). On a thin pool a large deposit can turn net yield negative at a narrow range and positive at a wide one.",
      `Downtime: Monte Carlo (constant σ, 15-minute steps) and replay (actual 1h high/low history) use the same horizon and the same range relative to the entry price. Replay needs at least 10 non-overlapping windows or it is reported as insufficient history.`,
    ],
    coingeckoFields: {
      [`/onchain/networks/solana/pools/${cfg.address}`]: {
        reserve_in_usd: a.reserve_in_usd,
        "volume_usd.h24": a.volume_usd.h24,
        base_token_price_quote_token: a.base_token_price_quote_token,
        quote_token_price_usd: a.quote_token_price_usd,
        "price_change_percentage.h24": a.price_change_percentage.h24,
      },
      [`/onchain/networks/solana/pools/${cfg.address}/ohlcv/minute?aggregate=5&currency=token`]: { candles: c5.length, firstClose: c5[0]?.c ?? null, lastClose: c5[c5.length - 1]?.c ?? null, fields: "[t,o,h,l,c,v] (v = volume in quote-token units)" },
      ...(c1h ? { [`/onchain/networks/solana/pools/${cfg.address}/ohlcv/hour?aggregate=1&currency=token`]: { candles: c1h.length, first: c1h[0]?.t ?? null, last: c1h[c1h.length - 1]?.t ?? null, usedFor: "downtime replay (high/low)" } } : {}),
    },
    referenceFields: ref.rawFields,
  };

  return {
    address: cfg.address,
    name: cfg.name,
    category: cfg.category,
    base: cfg.base,
    quote: cfg.quote,
    asOf: core.asOf, // the shared core's read time (same for the board and the pool page while the core is cached)
    measured: {
      tvlUsd: tvl,
      volume24hUsd: vol24,
      feeTierPct: baseFeeRate * 100,
      feeTierSource: fee.adaptive ? "Orca Whirlpool account feeRate = BASE fee only (adaptive-fee pool; Solana RPC)" : "Orca Whirlpool account feeRate (Solana RPC)",
      fee: { adaptive: fee.adaptive, feeTierIndexSeed: wp.feeTierIndexSeed, tickSpacing: wp.tickSpacing, baseFeePct: baseFeeRate * 100, protocolFeePct: wp.protocolFeeRate / 100, current: core.adaptiveNow },
      onchainPrice: P,
      coingeckoPoolPrice: Number(a.base_token_price_quote_token),
      referencePrice: ref.price,
      referenceLabel: ref.label,
      divergenceNowBps: divNow,
      divergence24h: div24,
      divergenceByRegime: divByRegime,
      priceChange24hPct: Number(a.price_change_percentage.h24),
      activeTick: wp.tickCurrentIndex,
      tickSpacing: wp.tickSpacing,
      slot: wp.slot,
    },
    model: {
      sigma,
      sigmaCandles: c5.length,
      sigmaInfo: sig,
      sigmaByRegime: sigReg,
      regimeYield,
      range: { lo: snapped.lo, hi: snapped.hi, tickLower: snapped.tickLower, tickUpper: snapped.tickUpper, pct: round(pct, 4) },
      liquidity: liquiditySummary(liq, quoteUsd > 0 ? vol24 / quoteUsd : NaN),
      fee,
      yield: y,
      sizeTable: SIZE_OPTIONS.map((d) => sizedYield(yin, d, tvl)),
      yieldAtBaseFee: yBase,
      lvrQuotePerDayActive: lvrQuoteYear / 365,
      lvrUsdPerDayActive: (lvrQuoteYear / 365) * quoteUsd,
      breakevenVolumeUsdPerDay: (y.breakevenVolumeQuotePerYear / 365) * quoteUsd,
      downtime: { simulatedOutOfRange: sim.outOfRangeFraction, horizonDays, sigmaUsed: sigma, replay, replaySigma, simulatedAtReplaySigma: simAtReplay },
    },
    dataQuality,
    feeCheck,
    inspection,
  };
}

// ---------- Stress planner inputs ----------
import { stressPlan, type StressRow, type StressScenario } from "./lvr";

/** Size-independent part of the planner (snapshot + Monte Carlo downtimes): cacheable per (pool, quantized range, horizon). Yields here are for an infinitesimal position. */
export async function buildPlan(cfg: PoolCfg, range: RangeSpec, horizonDays: number, scenarios?: StressScenario[]): Promise<{ snapshot: Snapshot; rows: StressRow[] }> {
  const paths = mcPaths(horizonDays);
  const snapshot = await buildSnapshot(cfg, { range, horizonDays, full: false, paths });
  const rows = stressPlan(planInputs(snapshot), horizonDays, scenarios, { paths: Math.min(400, paths) });
  return { snapshot, rows };
}

export const planInputs = (snapshot: Snapshot) => {
  const i = snapshot.inspection;
  return { P: i.P, Pa: snapshot.model.range.lo, Pb: snapshot.model.range.hi, Lactive: i.Lactive_real, Lfee: i.Lfee_real, sigma: i.sigmaAnnualized, feeRate: i.feeRate, protocolFeeRate: Math.round(i.protocolFeeRatePct * 100), volumeQuotePerYear: i.volumeQuotePerYear, quoteUsd: i.quoteUsd };
};

/** The same scenarios for a deposit of `depositUsd`: fees diluted by the position's own liquidity; the Monte Carlo downtimes of `rows` are reused (they do not depend on size). */
export function planRowsAtSize(snapshot: Snapshot, rows: StressRow[], horizonDays: number, depositUsd: number, scenarios?: StressScenario[]): StressRow[] {
  return stressPlan(planInputs(snapshot), horizonDays, scenarios, { depositUsd, downtimes: rows.map((r) => r.downtime) });
}
