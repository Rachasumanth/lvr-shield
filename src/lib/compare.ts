// "Same pair, other pools / fee tiers" (read-only comparison, MODEL ESTIMATE for the yield columns).
// Discovery is ON-CHAIN (siblings.ts): a Whirlpool address is a PDA of (config, mintA, mintB, fee tier index), so every fee tier of the pair is derived and read in ONE
// getMultipleAccounts call and validated (owner, discriminator, config, mints, fee-tier seed). CoinGecko is only used to PRICE the siblings: one cached
// pools/multi call gives TVL and 24h volume. A sibling CoinGecko does not index is shown as "not indexed by CoinGecko: on-chain liquidity only", with no volume,
// no TVL and no yield (nothing is invented). For indexed siblings the 5m candles, effective liquidity and sigma are built exactly as for the curated pool.
import { getPoolOhlcv } from "./coingecko";
import type { Candle } from "./coingecko";
import { cached } from "./cache";
import { TTL } from "./config";
import { defaultRange, DEFAULT_RANGE_PCT, getCore, LOOKBACK_DAYS, orientationFor, snapRange } from "./board";
import { getLiquidity, type LiquiditySnapshot } from "./liquidity";
import { subsampledSigma, ROBUST_SAMPLE_SEC, yieldModel } from "./lvr";
import { liquidityReal, priceFromSqrtX64, type WhirlpoolState } from "./orca";
import { fetchOrcaStats, resolveEffectiveFee, type FeeEffective } from "./adaptiveFee";
import { discoverSiblings, fetchSiblingMarkets, orientCandles, rankSiblings, type Discovery, type OnChainSibling, type SiblingMarket } from "./siblings";
import type { PoolCfg } from "./pools";

export const MAX_SIBLINGS = 5;
export const ON_CHAIN_ONLY_NOTE = "not indexed by CoinGecko: on-chain liquidity only";

export type CompareRow = {
  address: string;
  name: string;
  isSelf: boolean;
  curated: boolean; // in data/pools.json (siblings that are not curated cannot be staged)
  feeTierIndex: number; // the PDA seed: = tick spacing for a static tier, 1025..1036 for an adaptive tier
  feeTierPct: number; // BASE fee (Whirlpool account feeRate); for an adaptive pool the model uses `effectiveFeePct`
  adaptive: boolean; // fee_tier_index_seed != tick spacing
  effectiveFeePct: number; // f_eff used for fee APR: = feeTierPct for static pools
  feeSource: string;
  feeLowerBound: boolean; // adaptive pool whose effective fee is unknown: fee APR is a lower bound
  tickSpacing: number;
  /** CoinGecko lists TVL and 24h volume for this pool. false = "not indexed by CoinGecko: on-chain liquidity only" (no volume, no TVL, no yield). */
  indexed: boolean;
  marketNote: string | null; // why a pool is not indexed (or the CoinGecko lookup failure)
  /** Why this sibling has no σ / fee / yield figures (not indexed, no trades in 24h, no active liquidity); null when the model ran. Never set on the curated pool's own row. */
  yieldNote: string | null;
  tvlUsd: number | null; // CoinGecko pools/multi (MEASURED); null when not indexed
  volume24hUsd: number | null;
  price: number; // quote per base (curated orientation) from the pool's own sqrtPrice
  priceVsSelfPct: number | null; // price / the curated pool's price - 1, in %: a stale or empty pool shows a gap
  activeL: number; // one-tick L at the pool's read time (reference only)
  effectiveL: number; // L used for fees: L_eff (volume-weighted harmonic L over the last 24h of traded ticks); NaN = insufficient liquidity data
  lSource: "effective" | "one-tick"; // "one-tick" = a sibling with too little tick/candle data fell back to the one-tick L (marked in the table)
  lNote: string | null;
  lRatio: number | null; // L_eff / L_now when L_eff exists
  lFlagged: boolean; // |L_eff / L_now - 1| > 25%
  asOf: string;
  slot: number;
  sigma: number; // NaN/null = insufficient data
  sigmaSource: string;
  sigmaReturnsPerOffset: number;
  rangePct: number; // actual half-width after tick snapping
  feeApr: number;
  lvrDrag: number;
  netApr: number;
  volumeCoverage: number;
  inRange: boolean;
};

export type SkippedSibling = { address: string; reason: string; feeTierIndex?: number | null; label?: string };

export type Compare = {
  asOf: string;
  pair: string;
  rangePct: number;
  maxSiblings: number;
  discovery: {
    method: "pda";
    config: string | null;
    configVerified: boolean;
    pdaVerified: boolean; // the curated pool's own address re-derived from its mints, config and fee-tier seed
    candidates: number; // fee-tier PDAs derived
    notInitialized: number; // fee tiers where this pair has no pool
    found: number; // other initialized Whirlpools of this pair
    slot: number | null;
    error: string | null;
  };
  marketSource: string;
  marketError: string | null;
  rows: CompareRow[]; // self first, then siblings: CoinGecko-indexed by 24h volume, then on-chain-only
  siblings: number;
  skipped: SkippedSibling[];
  message: string | null;
};

const tierLabel = (feeRate: number | null, ts: number | null, adaptive: boolean | null) => `${feeRate == null ? "?" : `${(feeRate / 1e4).toFixed(2)}%`} fee tier${ts == null ? "" : `, tick ${ts}`}${adaptive ? ", adaptive" : ""}`;

type Basis = Pick<LiquiditySnapshot, "status" | "reason" | "Lnow" | "Leff" | "ratio" | "flagged" | "asOf" | "slot">;
type Market = { tvlUsd: number; volume24hUsd: number; quoteUsd: number };

type Ctx = { P: number; Pa: number; Pb: number; L: number; Lfee: number; feeRate: number; protocolFeeRate: number; volumeQuotePerYear: number };
function yieldFor(c: Ctx, sigma: number) {
  const { L, ...rest } = c;
  const y = yieldModel({ ...rest, Lactive: L, sigma });
  return { feeApr: y.feeApr, lvrDrag: y.lvrDrag, netApr: y.netApr, volumeCoverage: y.volumeCoverage, inRange: y.inRange };
}

type RowIn = {
  cfg: PoolCfg;
  address: string;
  isSelf: boolean;
  curated: boolean;
  feeTierIndex: number;
  wp: WhirlpoolState;
  basis: Basis;
  c5: Candle[]; // curated orientation
  fee: FeeEffective;
  market: Market | null;
  marketNote: string | null;
  selfPrice: number | null;
  sigmaWhy: string; // used when this pool's own candles cannot give a sigma
};

/** Build one table row. `market === null` = on-chain only: liquidity, fee tier and price are shown, every volume-dependent figure stays NaN. */
function buildRow(i: RowIn): { row: CompareRow; ctx: Ctx | null } {
  const { cfg, wp, basis } = i;
  const ecfg: PoolCfg = { ...cfg, address: i.address, name: `${cfg.base.symbol} / ${cfg.quote.symbol}`, flipped: wp.tokenMintA === cfg.quote.mint, tickSpacing: wp.tickSpacing, feeRate: wp.feeRate };
  const o = orientationFor(ecfg, wp.decimalsA, wp.decimalsB);
  const P = o.P(priceFromSqrtX64(wp.sqrtPriceX64, wp.decimalsA, wp.decimalsB));
  const L = basis.Lnow;
  const effOk = basis.status === "ok";
  // Curated pool: no effective L means "insufficient liquidity data" (same as the board). Sibling: fall back to the one-tick L and say so.
  const fallback = !effOk && !i.isSelf;
  const Lfee = effOk ? basis.Leff : fallback ? L : NaN;
  const snapped = snapRange(ecfg, wp, defaultRange(P));
  const baseFee = wp.feeRate / 1_000_000;
  const common = {
    address: i.address,
    name: ecfg.name,
    isSelf: i.isSelf,
    curated: i.curated,
    feeTierIndex: i.feeTierIndex,
    feeTierPct: baseFee * 100,
    adaptive: i.fee.adaptive,
    effectiveFeePct: i.fee.effectiveFeeRate * 100,
    feeSource: i.fee.sourceLabel,
    feeLowerBound: i.fee.lowerBound,
    tickSpacing: wp.tickSpacing,
    price: P,
    priceVsSelfPct: i.selfPrice && i.selfPrice > 0 && !i.isSelf ? (P / i.selfPrice - 1) * 100 : null,
    activeL: L,
    effectiveL: effOk ? basis.Leff : NaN,
    lSource: fallback ? ("one-tick" as const) : ("effective" as const),
    lNote: effOk ? null : basis.reason,
    lRatio: effOk ? basis.ratio : null,
    lFlagged: effOk && basis.flagged,
    asOf: basis.asOf,
    slot: basis.slot,
    rangePct: ((snapped.hi - snapped.lo) / 2 / P) * 100,
  };
  const noTrades = !!i.market && !i.isSelf && !(i.market.volume24hUsd > 0);
  if (!i.market || noTrades) {
    // On-chain only (CoinGecko has no volume or candles) or a listed pool with no trades in 24h: liquidity, fee tier and price are shown, every volume-dependent figure stays NaN.
    const row: CompareRow = {
      ...common,
      indexed: !!i.market,
      marketNote: i.market ? null : (i.marketNote ?? ON_CHAIN_ONLY_NOTE),
      yieldNote: i.market ? "no yield estimate: no trades in the last 24h (CoinGecko 24h volume is $0), so there is no fee income to model and no price history for σ" : "no σ, fee or yield estimate: CoinGecko has no volume or candles for this pool",
      tvlUsd: i.market ? i.market.tvlUsd : null,
      volume24hUsd: i.market ? i.market.volume24hUsd : null,
      lSource: "one-tick",
      lNote: i.market ? "no trades in 24h: only the one-tick L from the pool account is known" : "no CoinGecko candles or volume: only the one-tick L from the pool account is known",
      sigma: NaN,
      sigmaSource: i.market ? "none: no trades in the last 24h" : "none: no price history for a pool CoinGecko does not index",
      sigmaReturnsPerOffset: 0,
      feeApr: NaN,
      lvrDrag: NaN,
      netApr: NaN,
      volumeCoverage: NaN,
      inRange: P > snapped.lo && P < snapped.hi,
    };
    return { row, ctx: null };
  }
  const own = subsampledSigma(i.c5, { sampleSec: ROBUST_SAMPLE_SEC });
  const ownOk = Number.isFinite(own.sigma);
  const ctx: Ctx = { P, Pa: snapped.lo, Pb: snapped.hi, L, Lfee, feeRate: i.fee.effectiveFeeRate, protocolFeeRate: wp.protocolFeeRate, volumeQuotePerYear: i.market.quoteUsd > 0 ? (i.market.volume24hUsd / i.market.quoteUsd) * 365 : NaN };
  const row: CompareRow = {
    ...common,
    indexed: true,
    marketNote: null,
    yieldNote: null,
    tvlUsd: i.market.tvlUsd,
    volume24hUsd: i.market.volume24hUsd,
    sigma: own.sigma,
    sigmaSource: ownOk ? `own 5m candles (${own.returnsPerOffset} returns/offset)` : `pending-pair-fallback:${i.sigmaWhy}`,
    sigmaReturnsPerOffset: own.returnsPerOffset,
    ...yieldFor(ctx, own.sigma),
  };
  return { row, ctx };
}

const mintOf = (id: string) => id.replace(/^solana_/, "");

/** USD price of the curated pool's quote token from a CoinGecko pool record (CoinGecko may list the pair in the opposite order). */
function marketOf(cfg: PoolCfg, m: Pick<SiblingMarket, "tvlUsd" | "volume24hUsd" | "baseMint" | "quoteMint" | "baseTokenUsd" | "quoteTokenUsd">): Market {
  const quoteUsd = m.quoteMint === cfg.quote.mint ? m.quoteTokenUsd : m.baseTokenUsd;
  return { tvlUsd: m.tvlUsd, volume24hUsd: m.volume24hUsd, quoteUsd };
}

async function siblingRow(cfg: PoolCfg, s: OnChainSibling, m: SiblingMarket | undefined, marketNote: string | null, curated: Set<string>, selfPrice: number): Promise<{ row: CompareRow; ctx: Ctx | null }> {
  const wp = s.wp;
  const base = { cfg, address: s.address, isSelf: false, curated: curated.has(s.address), feeTierIndex: s.feeTierIndex, wp, selfPrice };
  const baseFeeRate = wp.feeRate / 1_000_000;
  const Lnow = liquidityReal(wp.liquidityRaw, wp.decimalsA, wp.decimalsB);
  const bare: Basis = { status: "insufficient", reason: "insufficient liquidity data: no 5-minute candles to place the traded price span", Lnow, Leff: NaN, ratio: NaN, flagged: false, asOf: new Date().toISOString(), slot: wp.slot };
  // A pool with no yield figures (not indexed, or no trades in 24h) needs no effective fee: its base fee is shown and nothing else is modeled.
  const baseOnly = resolveEffectiveFee({ adaptive: wp.adaptive, baseFeeRate, check: null, orca: null });
  if (!m) return buildRow({ ...base, basis: bare, c5: [], fee: baseOnly, market: null, marketNote, sigmaWhy: "" });
  const market = marketOf(cfg, m);
  if (!(m.volume24hUsd > 0)) return buildRow({ ...base, basis: bare, c5: [], fee: baseOnly, market, marketNote: null, sigmaWhy: "" });
  const inverted = m.quoteMint !== cfg.quote.mint; // CoinGecko lists this pool as (cfg quote / cfg base)
  const c5 = orientCandles(await getPoolOhlcv(s.address, { timeframe: "minute", aggregate: 5, lookbackDays: LOOKBACK_DAYS }), inverted);
  const liq = await getLiquidity({ address: s.address, tickSpacing: wp.tickSpacing, decA: wp.decimalsA, decB: wp.decimalsB, flipped: wp.tokenMintA === cfg.quote.mint, c5 });
  // Effective fee: static pools charge the base fee. An adaptive pool has no stored fee-growth history here, so it uses the Orca public 24h fees/volume, else the base fee flagged as a lower bound.
  const fee = resolveEffectiveFee({ adaptive: wp.adaptive, baseFeeRate, check: null, orca: wp.adaptive ? await fetchOrcaStats(s.address) : null });
  // liq.wp is the account at the same slot as the tick arrays behind L_eff
  return buildRow({ ...base, wp: liq.wp, basis: liq, c5, fee, market, marketNote: null, sigmaWhy: "this pool's own 5m candles had too few returns" });
}

export async function buildCompare(cfg: PoolCfg, curated: Set<string>): Promise<Compare> {
  // The curated pool uses the SAME shared core as the board and the pool page (same L_now, L_eff, volume, slot), so its row cannot disagree with them.
  const core = await getCore(cfg);
  const wpSelf = core.liq.wp;
  const a = core.pool.data.attributes;
  const quoteIsCgQuote = mintOf(core.pool.data.relationships.quote_token.data.id) === cfg.quote.mint;
  const selfMarket: Market = { tvlUsd: Number(a.reserve_in_usd), volume24hUsd: Number(a.volume_usd.h24), quoteUsd: Number(quoteIsCgQuote ? a.quote_token_price_usd : a.base_token_price_usd) };
  const self = buildRow({ cfg, address: cfg.address, isSelf: true, curated: curated.has(cfg.address), feeTierIndex: wpSelf.feeTierIndexSeed, wp: wpSelf, basis: core.liq, c5: core.c5, fee: core.fee, market: selfMarket, marketNote: null, selfPrice: null, sigmaWhy: "this pool's own 5m candles had too few returns" });

  const skipped: SkippedSibling[] = [];
  let disc: Discovery | null = null;
  let discError: string | null = null;
  try {
    disc = await discoverSiblings({ address: cfg.address, mintA: wpSelf.tokenMintA, mintB: wpSelf.tokenMintB, decA: wpSelf.decimalsA, decB: wpSelf.decimalsB });
  } catch (e) {
    discError = (e as Error).message.slice(0, 300);
  }
  for (const s of disc?.skipped ?? []) skipped.push({ address: s.address, feeTierIndex: s.feeTierIndex, label: tierLabel(s.feeRate, s.tickSpacing, s.adaptive), reason: s.reason });

  // Price the siblings with ONE CoinGecko pools/multi call (cached 10 min). A failure must not be shown as "not indexed".
  let markets = new Map<string, SiblingMarket>();
  let marketError: string | null = null;
  if (disc && disc.siblings.length) {
    try {
      markets = await fetchSiblingMarkets(disc.siblings.map((s) => s.address));
    } catch (e) {
      marketError = (e as Error).message.slice(0, 200);
    }
  }
  const pairMints = new Set([cfg.base.mint, cfg.quote.mint]);
  const pricedOk = (m: SiblingMarket | undefined) => !!m && pairMints.has(m.baseMint) && pairMints.has(m.quoteMint) && m.baseMint !== m.quoteMint;
  const noteFor = (m: SiblingMarket | undefined) => (marketError ? `CoinGecko pools/multi failed (${marketError.slice(0, 80)}): on-chain liquidity only` : m && !pricedOk(m) ? "CoinGecko lists different tokens for this address: on-chain liquidity only" : ON_CHAIN_ONLY_NOTE);

  const cands = (disc?.siblings ?? []).map((s) => {
    const m = markets.get(s.address);
    const ok = pricedOk(m);
    return { s, m: ok ? m : undefined, indexed: ok, volume24hUsd: ok ? m!.volume24hUsd : 0, tvlUsd: ok ? m!.tvlUsd : 0, liquidityRaw: s.wp.liquidityRaw, address: s.address };
  });
  const ranked = rankSiblings(cands, MAX_SIBLINGS);
  for (const d of ranked.dropped) {
    const w = d.item.s.wp;
    skipped.push({ address: d.item.address, feeTierIndex: d.item.s.feeTierIndex, label: tierLabel(w.feeRate, w.tickSpacing, w.adaptive), reason: d.reason });
  }

  const built = await Promise.all(
    ranked.kept.map(async (k) => {
      try {
        return await siblingRow(cfg, k.s, k.m, k.indexed ? null : noteFor(markets.get(k.s.address)), curated, self.row.price);
      } catch (e) {
        const w = k.s.wp;
        skipped.push({ address: k.s.address, feeTierIndex: k.s.feeTierIndex, label: tierLabel(w.feeRate, w.tickSpacing, w.adaptive), reason: (e as Error).message.slice(0, 160) });
        return null;
      }
    }),
  );
  // pair sigma = the curated pool's own robust sigma; used only when a sibling's own candles are too few
  const sibRows = built
    .filter((r): r is NonNullable<typeof r> => !!r)
    .map((r) => {
      if (r.ctx && r.row.sigmaSource.startsWith("pending-pair-fallback")) {
        const why = r.row.sigmaSource.slice("pending-pair-fallback:".length);
        const y = yieldFor(r.ctx, self.row.sigma);
        return { ...r.row, ...y, sigma: self.row.sigma, sigmaSource: `pair σ from ${cfg.name} (${why}: ${r.row.sigmaReturnsPerOffset}/offset)` };
      }
      return r.row;
    });
  // Display order = rank order (the cap above already used it); rankSiblings sorted CoinGecko-indexed pools by volume first.
  const order = new Map(ranked.kept.map((k, idx) => [k.address, idx]));
  sibRows.sort((x, y) => (order.get(x.address) ?? 0) - (order.get(y.address) ?? 0));
  const rows = [self.row, ...sibRows];
  const pair = `${cfg.base.symbol} / ${cfg.quote.symbol}`;
  return {
    asOf: new Date().toISOString(),
    pair,
    rangePct: DEFAULT_RANGE_PCT,
    maxSiblings: MAX_SIBLINGS,
    discovery: {
      method: "pda",
      config: disc?.config ?? null,
      configVerified: disc?.configVerified ?? false,
      pdaVerified: disc?.pdaVerified ?? false,
      candidates: disc?.candidates ?? 0,
      notInitialized: disc?.notInitialized ?? 0,
      found: disc?.found ?? 0,
      slot: disc?.slot ?? null,
      error: discError,
    },
    marketSource: "CoinGecko GeckoTerminal /onchain/networks/solana/pools/multi (one call, cached 10 min)",
    marketError,
    rows,
    siblings: sibRows.length,
    skipped,
    message: discError
      ? `Sibling discovery is unavailable: ${discError}`
      : sibRows.length
        ? null
        : disc && disc.found === 0
          ? `No other initialized Orca Whirlpool exists for ${pair}: ${disc.candidates} fee-tier addresses derived on-chain, ${disc.notInitialized} unused${skipped.length ? `, ${skipped.length} rejected (see below)` : ""}.`
          : `Other Whirlpools exist for ${pair} but none could be shown (see the skipped list below).`,
  };
}

export const compareCache = (cfg: PoolCfg, curated: Set<string>) => cached(`compare:${cfg.address}`, TTL.core, () => buildCompare(cfg, curated));
