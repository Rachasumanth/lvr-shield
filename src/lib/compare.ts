// "Same pair, other pools / fee tiers" (read-only comparison, MODEL ESTIMATE for the yield columns).
// Discovery: CoinGecko GET /onchain/networks/solana/tokens/{mint}/pools lists a token's top pools (20 per page, ordered by volume+liquidity).
// We scan up to MAX_PAGES pages of the less common token of the pair, keep Orca pools whose two tokens are exactly the pair, and read the
// fee tier from the Whirlpool account on-chain (CoinGecko's pool_fee_percentage is null for Orca). Siblings need not be in data/pools.json,
// but every address must be a valid base58 pubkey, appear in the CoinGecko response, and decode as a Whirlpool of the same two mints.
import { getPool, getPoolOhlcv, getTokenPools, type CgTokenPool } from "./coingecko";
import { cached } from "./cache";
import { TTL } from "./config";
import { defaultRange, DEFAULT_RANGE_PCT, getCore, LOOKBACK_DAYS, orientationFor, snapRange } from "./board";
import { getLiquidity, type LiquiditySnapshot } from "./liquidity";
import { subsampledSigma, ROBUST_SAMPLE_SEC, yieldModel } from "./lvr";
import { fetchWhirlpool, priceFromSqrtX64 } from "./orca";
import { fetchOrcaStats, resolveEffectiveFee, type FeeEffective } from "./adaptiveFee";
import type { PoolCfg } from "./pools";

export const MAX_SIBLINGS = 5;
export const MAX_PAGES = 5;
const HUBS = new Set([
  "So11111111111111111111111111111111111111112", // SOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export type CompareRow = {
  address: string;
  name: string;
  isSelf: boolean;
  curated: boolean; // in data/pools.json (siblings that are not curated cannot be staged)
  feeTierPct: number; // BASE fee (Whirlpool account feeRate); for an adaptive pool the model uses `effectiveFeePct`
  adaptive: boolean; // fee_tier_index_seed != tick spacing
  effectiveFeePct: number; // f_eff used for fee APR: = feeTierPct for static pools
  feeSource: string;
  feeLowerBound: boolean; // adaptive pool whose effective fee is unknown: fee APR is a lower bound
  tickSpacing: number;
  tvlUsd: number;
  volume24hUsd: number;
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

export type Compare = {
  asOf: string;
  pair: string;
  rangePct: number;
  scanned: { token: string; tokenSymbol: string; pages: number; poolsSeen: number; orcaPairPools: number };
  rows: CompareRow[]; // self first, then siblings by TVL
  siblings: number;
  skipped: { address: string; reason: string }[];
  message: string | null;
};

const mintOf = (id: string) => id.replace(/^solana_/, "");

export async function buildCompare(cfg: PoolCfg, curatedAddresses: Set<string>): Promise<Compare> {
  const scan = !HUBS.has(cfg.base.mint) ? cfg.base : !HUBS.has(cfg.quote.mint) ? cfg.quote : cfg.base;
  const pair = new Set([cfg.base.mint, cfg.quote.mint]);
  const seen: CgTokenPool[] = [];
  let pages = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await getTokenPools(scan.mint, page);
    pages++;
    seen.push(...r.data);
    if (r.data.length < 20) break;
  }
  const skipped: Compare["skipped"] = [];
  const matches = new Map<string, CgTokenPool>();
  for (const p of seen) {
    if (p.relationships.dex.data.id !== "orca") continue;
    const a = mintOf(p.relationships.base_token.data.id);
    const b = mintOf(p.relationships.quote_token.data.id);
    if (!(pair.has(a) && pair.has(b) && a !== b)) continue;
    const addr = p.attributes.address;
    if (!B58.test(addr)) {
      skipped.push({ address: String(addr).slice(0, 12), reason: "not a valid base58 address" });
      continue;
    }
    matches.set(addr, p);
  }
  const self = matches.get(cfg.address);
  const siblings = [...matches.values()]
    .filter((p) => p.attributes.address !== cfg.address)
    .sort((x, y) => Number(y.attributes.reserve_in_usd) - Number(x.attributes.reserve_in_usd))
    .slice(0, MAX_SIBLINGS);

  const targets: { addr: string; cg: CgTokenPool | undefined; isSelf: boolean }[] = [{ addr: cfg.address, cg: self, isSelf: true }, ...siblings.map((p) => ({ addr: p.attributes.address, cg: p, isSelf: false }))];
  const built = await Promise.all(
    targets.map(async (t) => {
      try {
        return await rowFor(cfg, t.addr, t.cg, t.isSelf, curatedAddresses);
      } catch (e) {
        const msg = (e as Error).message;
        skipped.push({ address: t.addr, reason: /not owned by the Orca Whirlpool program/.test(msg) ? "not a Whirlpool (concentrated-liquidity) account, e.g. a legacy Orca AMM pool: no fee tier or active L to read" : msg.slice(0, 160) });
        return null;
      }
    }),
  );
  const selfRow = built[0];
  // pair sigma = the curated pool's own robust sigma; used only when a sibling's own candles are too few
  const rows = built.filter((r): r is NonNullable<typeof r> => !!r).map((r) => {
    if (r.row.sigmaSource === "pending-pair-fallback" && selfRow) {
      const y = yieldFor(r.ctx, selfRow.row.sigma);
      return { ...r.row, ...y, sigma: selfRow.row.sigma, sigmaSource: `pair σ from ${cfg.name} (this pool's own 5m candles had too few returns: ${r.row.sigmaReturnsPerOffset}/offset)` };
    }
    return r.row;
  });
  const sibs = rows.filter((r) => !r.isSelf).sort((a, b) => b.tvlUsd - a.tvlUsd);
  const ordered = [...rows.filter((r) => r.isSelf), ...sibs];
  return {
    asOf: new Date().toISOString(),
    pair: `${cfg.base.symbol} / ${cfg.quote.symbol}`,
    rangePct: DEFAULT_RANGE_PCT,
    scanned: { token: scan.mint, tokenSymbol: scan.symbol, pages, poolsSeen: seen.length, orcaPairPools: matches.size },
    rows: ordered,
    siblings: sibs.length,
    skipped,
    message: sibs.length
      ? null
      : `No other Orca Whirlpool for ${cfg.base.symbol} / ${cfg.quote.symbol} appears in the top ${seen.length} ${scan.symbol} pools that CoinGecko lists (${pages} page${pages === 1 ? "" : "s"}). This is the only Orca fee tier for this pair that CoinGecko surfaces${skipped.length ? `; ${skipped.length} other Orca pool(s) of this pair were skipped (see below)` : ""}.`,
  };
}

type Ctx = { P: number; Pa: number; Pb: number; L: number; Lfee: number; feeRate: number; protocolFeeRate: number; volumeQuotePerYear: number };
function yieldFor(c: Ctx, sigma: number) {
  const { L, ...rest } = c;
  const y = yieldModel({ ...rest, Lactive: L, sigma });
  return { feeApr: y.feeApr, lvrDrag: y.lvrDrag, netApr: y.netApr, volumeCoverage: y.volumeCoverage, inRange: y.inRange };
}

async function rowFor(cfg: PoolCfg, address: string, cg: CgTokenPool | undefined, isSelf: boolean, curated: Set<string>) {
  // The curated pool itself uses the SAME shared core as the board and the pool page (same L_now, L_eff, volume, slot), so its row cannot disagree with them.
  const core = isSelf ? await getCore(cfg) : null;
  if (core) cg = { id: core.pool.data.id, attributes: core.pool.data.attributes, relationships: core.pool.data.relationships };
  if (!cg) throw new Error("not in the CoinGecko token-pools response");
  const c5 = core ? core.c5 : await getPoolOhlcv(address, { timeframe: "minute", aggregate: 5, lookbackDays: LOOKBACK_DAYS });
  let liq: LiquiditySnapshot;
  if (core) liq = core.liq;
  else {
    const w0 = await fetchWhirlpool(address); // verifies the account is owned by the Whirlpool program; gives tick spacing and decimals
    const flipped = w0.tokenMintA === cfg.quote.mint;
    liq = await getLiquidity({ address, tickSpacing: w0.tickSpacing, decA: w0.decimalsA, decB: w0.decimalsB, flipped, c5 });
  }
  const wp = liq.wp;
  const mints = new Set([wp.tokenMintA, wp.tokenMintB]);
  if (!(mints.has(cfg.base.mint) && mints.has(cfg.quote.mint))) throw new Error("on-chain Whirlpool tokens do not match the pair");
  // Effective fee: the curated pool shares the board's (on-chain window, else Orca 24h, else base); a sibling has no stored fee-growth history, so
  // it uses the Orca 24h fees/volume, else the base fee flagged as a lower bound.
  const baseFee = wp.feeRate / 1_000_000;
  const fee: FeeEffective = core ? core.fee : resolveEffectiveFee({ adaptive: !!wp.adaptive, baseFeeRate: baseFee, check: null, orca: wp.adaptive ? await fetchOrcaStats(address) : null });
  const ecfg: PoolCfg = { ...cfg, address, name: cg.attributes.name, flipped: wp.tokenMintA === cfg.quote.mint, tickSpacing: wp.tickSpacing, feeRate: wp.feeRate };
  const o = orientationFor(ecfg, wp.decimalsA, wp.decimalsB);
  const P = o.P(priceFromSqrtX64(wp.sqrtPriceX64, wp.decimalsA, wp.decimalsB));
  const L = liq.Lnow;
  // Curated pool: no effective L means "insufficient liquidity data" (same as the board). Sibling: fall back to the one-tick L and say so.
  const effOk = liq.status === "ok";
  const fallback = !effOk && !isSelf;
  const Lfee = effOk ? liq.Leff : fallback ? L : NaN;
  const a = cg.attributes;
  const quoteIsCgQuote = mintOf(cg.relationships.quote_token.data.id) === cfg.quote.mint;
  const quoteUsd = Number(quoteIsCgQuote ? a.quote_token_price_usd : a.base_token_price_usd);
  const vol24 = Number(a.volume_usd.h24);
  const snapped = snapRange(ecfg, wp, defaultRange(P));
  const own = subsampledSigma(c5, { sampleSec: ROBUST_SAMPLE_SEC });
  const ctx: Ctx = { P, Pa: snapped.lo, Pb: snapped.hi, L, Lfee, feeRate: fee.effectiveFeeRate, protocolFeeRate: wp.protocolFeeRate, volumeQuotePerYear: quoteUsd > 0 ? (vol24 / quoteUsd) * 365 : NaN };
  const ownOk = Number.isFinite(own.sigma);
  const row: CompareRow = {
    address,
    name: a.name,
    isSelf,
    curated: curated.has(address),
    feeTierPct: baseFee * 100,
    adaptive: fee.adaptive,
    effectiveFeePct: fee.effectiveFeeRate * 100,
    feeSource: fee.sourceLabel,
    feeLowerBound: fee.lowerBound,
    tickSpacing: wp.tickSpacing,
    tvlUsd: Number(a.reserve_in_usd),
    volume24hUsd: vol24,
    activeL: L,
    effectiveL: effOk ? liq.Leff : NaN,
    lSource: fallback ? "one-tick" : "effective",
    lNote: effOk ? null : liq.reason,
    lRatio: effOk ? liq.ratio : null,
    lFlagged: effOk && liq.flagged,
    asOf: liq.asOf,
    slot: liq.slot,
    sigma: own.sigma,
    sigmaSource: ownOk ? `own 5m candles (${own.returnsPerOffset} returns/offset)` : "pending-pair-fallback",
    sigmaReturnsPerOffset: own.returnsPerOffset,
    rangePct: ((snapped.hi - snapped.lo) / 2 / P) * 100,
    ...yieldFor(ctx, own.sigma),
  };
  return { row, ctx };
}

export const compareCache = (cfg: PoolCfg, curated: Set<string>) => cached(`compare:${cfg.address}`, TTL.core, () => buildCompare(cfg, curated));
