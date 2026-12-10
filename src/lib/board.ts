import { getPool, getPoolOhlcv, type CgPoolResponse } from "./coingecko";
import { fetchWhirlpool, priceFromSqrtX64, priceFromTick, liquidityReal, alignTick, tickFromPrice, type WhirlpoolState } from "./orca";
import { referenceSeries, referenceSnapshot, type RefSnapshot } from "./reference";
import { divergenceBps, divergenceSeries, realizedSigma, replayDowntime, sigmaByRegime, simulateDowntime, summarizeDivergence, yieldModel, lvrRatePerYear, type YieldResult } from "./lvr";
import { usRegime } from "./regime";
import type { PoolCfg } from "./pools";

export const LOOKBACK_DAYS = 7;
export const SIGMA_CANDLE = "5m";
export const DEFAULT_RANGE_PCT = 10; // default hypothetical position: +/-10% around P
export const DEFAULT_HORIZON_DAYS = 7;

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
    feeTierPct: number; // from onchain feeRate
    feeTierSource: string;
    onchainPrice: number; // quote per base, from sqrtPrice
    coingeckoPoolPrice: number;
    referencePrice: number | null;
    referenceLabel: string;
    divergenceNowBps: number | null; // pool (onchain) vs CoinGecko global reference
    divergence24h: ReturnType<typeof summarizeDivergence>;
    divergenceByRegime?: Record<string, ReturnType<typeof summarizeDivergence>>;
    priceChange24hPct: number;
    activeTick: number;
    tickSpacing: number;
    slot: number;
  };
  // ---- [MODEL ESTIMATE] ----
  model: {
    sigma: number; // annualized realized volatility (5m candles)
    sigmaCandles: number;
    sigmaByRegime?: Record<string, { sigma: number; returns: number }>;
    range: { lo: number; hi: number; tickLower: number; tickUpper: number; pct: number };
    yield: YieldResult;
    lvrQuotePerDayActive: number; // sigma^2 * L * sqrt(P) / 4, per day, whole active liquidity
    lvrUsdPerDayActive: number;
    downtime: { simulatedOutOfRange: number; replayOutOfRange: number; horizonDays: number };
  };
  inspection: Inspection;
};

export type Inspection = {
  formula: string;
  units: string;
  P: number;
  PorcaOrientation: number;
  sqrtPriceX64: string;
  Lactive_raw: string;
  Lactive_real: number;
  activeTick: number;
  tickSpacing: number;
  activeTickBounds: { lower: number; upper: number; priceLower: number; priceUpper: number };
  positionTickBounds: { lower: number; upper: number };
  lookback: { days: number; candle: string; from: string | null; to: string | null; candles: number };
  sigmaAnnualized: number;
  feeRate: number;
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

export type SnapshotOpts = { range?: RangeSpec; horizonDays?: number; full?: boolean };

export async function buildSnapshot(cfg: PoolCfg, opts: SnapshotOpts = {}, preloaded?: { pool?: CgPoolResponse }): Promise<Snapshot> {
  const full = opts.full ?? true;
  const horizonDays = opts.horizonDays ?? DEFAULT_HORIZON_DAYS;
  const spec = { baseCoinId: cfg.base.cgCoinId, quoteCoinId: cfg.quote.cgCoinId, rwaId: cfg.rwaId ?? undefined };

  const [pool, wp, c5, ref] = await Promise.all([
    preloaded?.pool ?? getPool(cfg.address),
    fetchWhirlpool(cfg.address),
    getPoolOhlcv(cfg.address, { timeframe: "minute", aggregate: 5, bars: LOOKBACK_DAYS * 288 }),
    referenceSnapshot(spec),
  ]);
  const a = pool.data.attributes;
  const o = orientationFor(cfg, wp.decimalsA, wp.decimalsB);
  const pOrca = priceFromSqrtX64(wp.sqrtPriceX64, wp.decimalsA, wp.decimalsB);
  const P = o.P(pOrca);
  const L = liquidityReal(wp.liquidityRaw, wp.decimalsA, wp.decimalsB);
  const feeRate = wp.feeRate / 1_000_000;
  const quoteUsd = Number(a.quote_token_price_usd);
  const vol24 = Number(a.volume_usd.h24);
  const tvl = Number(a.reserve_in_usd);

  // volatility from candles (measured prices -> model input)
  const vol = realizedSigma(c5);
  const sigma = vol.sigma;

  // range
  const requested = opts.range ?? defaultRange(P);
  const snapped = snapRange(cfg, wp, requested);
  const volumeQuotePerYear = quoteUsd > 0 ? (vol24 / quoteUsd) * 365 : NaN;
  const y = yieldModel({ P, Pa: snapped.lo, Pb: snapped.hi, Lactive: L, sigma, feeRate, protocolFeeRate: wp.protocolFeeRate, volumeQuotePerYear });
  const lvrQuoteYear = lvrRatePerYear(sigma, L, P);
  const sim = simulateDowntime(P, snapped.lo, snapped.hi, sigma, horizonDays, 600, 11);
  const pct = ((snapped.hi - snapped.lo) / 2 / P) * 100;
  const replay = replayDowntime(c5, snapped.lo / P, snapped.hi / P, Math.min(horizonDays, 1) * 86400);

  // divergence (measured): pool vs CoinGecko global reference
  let div24 = summarizeDivergence([]);
  let divByRegime: Record<string, ReturnType<typeof summarizeDivergence>> | undefined;
  let sigReg: Snapshot["model"]["sigmaByRegime"];
  if (full) {
    const refSeries1d = await referenceSeries(spec, 1);
    const last24 = c5.filter((c) => c.t * 1000 >= Date.now() - 24 * 3600_000);
    div24 = summarizeDivergence(divergenceSeries(last24, refSeries1d, 10 * 60_000));
    if (cfg.category === "tokenized-stock") {
      const refSeries7d = await referenceSeries(spec, 7); // hourly granularity at this horizon
      const ds = divergenceSeries(c5, refSeries7d, 30 * 60_000);
      const by: Record<string, { t: number; bps: number }[]> = { "us-market-hours": [], "off-hours": [], weekend: [] };
      for (const d of ds) by[usRegime(d.t)].push(d);
      divByRegime = Object.fromEntries(Object.entries(by).map(([k, v]) => [k, summarizeDivergence(v)]));
      const sr = sigmaByRegime(c5);
      sigReg = Object.fromEntries(Object.entries(sr).map(([k, v]) => [k, { sigma: v.sigma, returns: v.returns }]));
    }
  }
  const divNow = ref.price ? divergenceBps(P, ref.price) : null;

  const lo = c5[0]?.t;
  const hi = c5[c5.length - 1]?.t;
  const activeLower = Math.floor(wp.tickCurrentIndex / wp.tickSpacing) * wp.tickSpacing;
  const pL = priceFromTick(activeLower, wp.decimalsA, wp.decimalsB);
  const pU = priceFromTick(activeLower + wp.tickSpacing, wp.decimalsA, wp.decimalsB);

  const inspection: Inspection = {
    formula: "LVR rate = σ² · L · √P / 4 (quote units per year) while in range; 0 LVR and 0 fees while out of range",
    units: `P = ${cfg.quote.symbol} per ${cfg.base.symbol}; L in real units (L_raw / 10^((decA+decB)/2)); σ annualized`,
    P,
    PorcaOrientation: pOrca,
    sqrtPriceX64: wp.sqrtPriceX64.toString(),
    Lactive_raw: wp.liquidityRaw.toString(),
    Lactive_real: L,
    activeTick: wp.tickCurrentIndex,
    tickSpacing: wp.tickSpacing,
    activeTickBounds: { lower: activeLower, upper: activeLower + wp.tickSpacing, priceLower: o.P(pL), priceUpper: o.P(pU) },
    positionTickBounds: { lower: snapped.tickLower, upper: snapped.tickUpper },
    lookback: { days: LOOKBACK_DAYS, candle: SIGMA_CANDLE, from: lo ? new Date(lo * 1000).toISOString() : null, to: hi ? new Date(hi * 1000).toISOString() : null, candles: c5.length },
    sigmaAnnualized: sigma,
    feeRate,
    protocolFeeRatePct: wp.protocolFeeRate / 100,
    volumeQuotePerYear,
    flipped: cfg.flipped,
    assumptions: [
      "Zero-drift GBM; σ held constant over the horizon.",
      "Fee income per unit liquidity = LP fee × 24h volume (quote units) × 365 ÷ active L. Assumes today's volume flows through today's active L.",
      "Active L is held constant (no liquidity migration or competing LPs entering).",
      "σ is realized from 5-minute pool candles using real elapsed time; missing intervals are not filled. Pool microstructure noise can bias σ upward.",
      "Net yield = Fee APR − Modeled LVR drag, on position value, while in range; out of range both are 0.",
    ],
    coingeckoFields: {
      [`/onchain/networks/solana/pools/${cfg.address}`]: {
        reserve_in_usd: a.reserve_in_usd,
        "volume_usd.h24": a.volume_usd.h24,
        base_token_price_quote_token: a.base_token_price_quote_token,
        quote_token_price_usd: a.quote_token_price_usd,
        "price_change_percentage.h24": a.price_change_percentage.h24,
      },
      [`/onchain/networks/solana/pools/${cfg.address}/ohlcv/minute?aggregate=5&currency=token`]: { candles: c5.length, firstClose: c5[0]?.c ?? null, lastClose: c5[c5.length - 1]?.c ?? null, fields: "[t,o,h,l,c,v]" },
    },
    referenceFields: ref.rawFields,
  };

  return {
    address: cfg.address,
    name: cfg.name,
    category: cfg.category,
    base: cfg.base,
    quote: cfg.quote,
    asOf: new Date().toISOString(),
    measured: {
      tvlUsd: tvl,
      volume24hUsd: vol24,
      feeTierPct: feeRate * 100,
      feeTierSource: "Orca Whirlpool account feeRate (Solana RPC)",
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
      sigmaCandles: vol.candles,
      sigmaByRegime: sigReg,
      range: { lo: snapped.lo, hi: snapped.hi, tickLower: snapped.tickLower, tickUpper: snapped.tickUpper, pct: round(pct, 4) },
      yield: y,
      lvrQuotePerDayActive: lvrQuoteYear / 365,
      lvrUsdPerDayActive: (lvrQuoteYear / 365) * quoteUsd,
      downtime: { simulatedOutOfRange: sim.outOfRangeFraction, replayOutOfRange: replay.outOfRangeFraction, horizonDays },
    },
    inspection,
  };
}


// ---------- Stress planner inputs ----------
import { stressPlan, type StressRow, type StressScenario } from "./lvr";

export async function buildPlan(cfg: PoolCfg, range: RangeSpec, horizonDays: number, scenarios?: StressScenario[]): Promise<{ snapshot: Snapshot; rows: StressRow[] }> {
  const snapshot = await buildSnapshot(cfg, { range, horizonDays, full: false });
  const i = snapshot.inspection;
  const rows = stressPlan(
    { P: i.P, Pa: snapshot.model.range.lo, Pb: snapshot.model.range.hi, Lactive: i.Lactive_real, sigma: i.sigmaAnnualized, feeRate: i.feeRate, protocolFeeRate: i.protocolFeeRatePct * 100, volumeQuotePerYear: i.volumeQuotePerYear },
    horizonDays,
    scenarios,
  );
  return { snapshot, rows };
}
