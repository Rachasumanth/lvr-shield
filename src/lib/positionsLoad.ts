// "My positions": read-only chain reads and assembly. Never signs, never sends, never holds a key.
import { address, type Address } from "@solana/kit";
import { fetchPositionsForOwner } from "@orca-so/whirlpools";
import { fetchAllMaybeTickArray, fetchAllMaybeWhirlpool, getTickArrayAddress } from "@orca-so/whirlpools-client";
import { collectFeesQuote, decreaseLiquidityQuote, getTickArrayStartTickIndex, getTickIndexInArray } from "@orca-so/whirlpools-core";
import { buildSnapshot } from "./board";
import { cached } from "./cache";
import { TTL } from "./config";
import { findPool, POOLS, type PoolCfg } from "./pools";
import { pacedKitRpc, rpcCall } from "./simulate";
import { priceFromSqrtX64 } from "./orca";
import {
  BoundedTtlCache,
  capPositions,
  classifyState,
  fin,
  liquidityToReal,
  MAX_POSITIONS,
  modelForRange,
  NOT_CURATED,
  orient,
  POSITIONS_CACHE_MAX,
  POSITIONS_CACHE_MS,
  rawToReal,
  RESPONSE_NOTES,
  whatIf,
  WHATIF_BASIS,
  type Amount,
  type ModelEstimate,
  type ModelInputs,
  type PositionRow,
  type PositionsResponse,
  type TokenInfo,
} from "./positions";

type Rpc = ReturnType<typeof pacedKitRpc>;

// Known token symbols and decimals come from the curated pool list (verified against the chain); other mints are read from the chain.
const KNOWN = new Map<string, { symbol: string; decimals: number }>(POOLS.flatMap((p) => [p.base, p.quote].map((t) => [t.mint, { symbol: t.symbol, decimals: t.decimals }] as const)));
const shortMint = (m: string) => `${m.slice(0, 4)}…${m.slice(-4)}`;

const ownerCache = new BoundedTtlCache<PositionsResponse>(POSITIONS_CACHE_MS, POSITIONS_CACHE_MAX);
export const clearPositionsCache = () => ownerCache.clear();

/** Positions for one owner, cached 30 s per owner (bounded, in-flight de-duplicated). */
export function getPositions(owner: string): Promise<PositionsResponse> {
  return ownerCache.get(owner, () => loadPositions(owner));
}

async function mintDecimals(mints: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const need = [...new Set(mints)].filter((m) => !KNOWN.has(m));
  for (const m of mints) if (KNOWN.has(m)) out.set(m, KNOWN.get(m)!.decimals);
  for (let i = 0; i < need.length; i += 100) {
    const chunk = need.slice(i, i + 100);
    const r = await rpcCall<{ value: ({ data: [string, string] } | null)[] }>("getMultipleAccounts", [chunk, { encoding: "base64", commitment: "confirmed" }]);
    r.value.forEach((v, j) => {
      if (v) out.set(chunk[j], Buffer.from(v.data[0], "base64")[44]); // SPL Mint and Token-2022 Mint: decimals at byte 44
    });
  }
  return out;
}

/** Board inputs for one curated pool: the same cached snapshot the pool page serves (sigma, L_eff, fee tier, volume, USD price). */
async function modelInputs(cfg: PoolCfg): Promise<ModelInputs> {
  return cached(`posmodel:${cfg.address}`, Math.min(TTL.core, 30_000), async () => {
    const s = await buildSnapshot(cfg, { full: false });
    const i = s.inspection;
    return {
      P: i.P,
      sigma: i.sigmaAnnualized,
      Lfee: i.Lfee_real,
      Lactive: i.Lactive_real,
      feeRate: i.feeRate,
      protocolFeeRate: i.protocolFeeRatePct * 100,
      volumeQuotePerYear: i.volumeQuotePerYear,
      quoteUsd: i.quoteUsd,
      asOf: s.asOf,
      volume24hUsd: s.measured.volume24hUsd,
    };
  });
}

type Flat = { address: string; data: PositionData; bundled: boolean; bundleMint: string | null; tokenProgram: string | null; liquidity: bigint };
type PositionData = {
  whirlpool: string;
  positionMint: string;
  liquidity: bigint;
  tickLowerIndex: number;
  tickUpperIndex: number;
  feeGrowthCheckpointA: bigint;
  feeOwedA: bigint;
  feeGrowthCheckpointB: bigint;
  feeOwedB: bigint;
  rewardInfos: { growthInsideCheckpoint: bigint; amountOwed: bigint }[];
};

export async function loadPositions(owner: string): Promise<PositionsResponse> {
  const rpc: Rpc = pacedKitRpc();
  const found = await fetchPositionsForOwner(rpc as never, address(owner));
  const flat: Flat[] = [];
  for (const p of found) {
    if (p.isPositionBundle) {
      for (const bp of p.positions) flat.push({ address: bp.address as string, data: bp.data as unknown as PositionData, bundled: true, bundleMint: p.data.positionBundleMint as string, tokenProgram: p.tokenProgram as string, liquidity: bp.data.liquidity });
    } else {
      flat.push({ address: p.address as string, data: p.data as unknown as PositionData, bundled: false, bundleMint: null, tokenProgram: p.tokenProgram as string, liquidity: p.data.liquidity });
    }
  }
  const { shown, total, truncated } = capPositions(flat, MAX_POSITIONS);
  const fetchedAt = new Date().toISOString();
  const base = { owner, fetchedAt, cap: MAX_POSITIONS, total, shown: shown.length, truncated, truncationNote: truncated ? `Showing ${shown.length} of ${total} positions (positions with liquidity first, largest liquidity first). The rest are not listed.` : null, notes: RESPONSE_NOTES, source: "Orca SDK fetchPositionsForOwner + on-chain Whirlpool and tick accounts via the server RPC (read-only)" };
  if (!shown.length) return { ...base, positions: [] };

  // Pools, in one batched read.
  const poolAddrs = [...new Set(shown.map((s) => s.data.whirlpool as string))];
  const pools = new Map((await fetchAllMaybeWhirlpool(rpc as never, poolAddrs as Address[])).map((a) => [a.address as string, a] as const));
  const decimals = await mintDecimals([...pools.values()].flatMap((p) => (p.exists ? [p.data.tokenMintA as string, p.data.tokenMintB as string] : [])));

  // Tick arrays holding the lower and upper tick of every position with liquidity (needed for fees accrued since the last update).
  const tickAddr = new Map<string, Promise<string>>();
  const tickKey = (pool: string, tick: number, spacing: number) => `${pool}:${getTickArrayStartTickIndex(tick, spacing)}`;
  const wanted: { key: string; pool: string; start: number }[] = [];
  for (const s of shown) {
    const wp = pools.get(s.data.whirlpool);
    if (!wp?.exists || s.liquidity === 0n) continue;
    for (const t of [s.data.tickLowerIndex, s.data.tickUpperIndex]) {
      const k = tickKey(s.data.whirlpool, t, wp.data.tickSpacing);
      if (!wanted.some((w) => w.key === k)) wanted.push({ key: k, pool: s.data.whirlpool, start: getTickArrayStartTickIndex(t, wp.data.tickSpacing) });
    }
  }
  for (const w of wanted) tickAddr.set(w.key, getTickArrayAddress(w.pool as Address, w.start).then((x) => x[0] as string));
  const addrs = await Promise.all(wanted.map((w) => tickAddr.get(w.key)!));
  const arrays = new Map<string, Awaited<ReturnType<typeof fetchAllMaybeTickArray>>[number]>();
  for (let i = 0; i < addrs.length; i += 100) {
    const part = await fetchAllMaybeTickArray(rpc as never, addrs.slice(i, i + 100) as Address[]);
    part.forEach((a, j) => arrays.set(wanted[i + j].key, a));
  }

  // Board inputs for the curated pools present in this wallet (failures degrade to "n/a" per position, never to a guess).
  const curated = [...new Set(poolAddrs)].flatMap((a) => (findPool(a) ? [findPool(a)!] : []));
  const models = new Map<string, { ok: true; v: ModelInputs } | { ok: false; reason: string }>();
  await Promise.all(
    curated.map(async (cfg) => {
      try {
        models.set(cfg.address, { ok: true, v: await modelInputs(cfg) });
      } catch (e) {
        models.set(cfg.address, { ok: false, reason: `n/a: board snapshot unavailable (${(e as Error).message.slice(0, 120)})` });
      }
    }),
  );

  const positions: PositionRow[] = shown.map((s) => {
    const wp = pools.get(s.data.whirlpool);
    if (!wp?.exists) return unavailableRow(s, "pool account not found on chain");
    const a = decimals.get(wp.data.tokenMintA as string);
    const b = decimals.get(wp.data.tokenMintB as string);
    if (a === undefined || b === undefined) return unavailableRow(s, "token mint decimals could not be read");
    return buildRow(s, wp.data as never, a, b, arrays, tickKey, models);
  });
  return { ...base, positions };
}

function tokenInfo(mint: string, decimals: number): TokenInfo {
  return { mint, symbol: KNOWN.get(mint)?.symbol ?? shortMint(mint), decimals };
}
const amt = (raw: bigint, dec: number): Amount => ({ raw: raw.toString(), amount: fin(rawToReal(raw, dec)) });

type WhirlpoolData = {
  tickSpacing: number;
  feeRate: number;
  protocolFeeRate: number;
  sqrtPrice: bigint;
  tickCurrentIndex: number;
  tokenMintA: string;
  tokenMintB: string;
  feeGrowthGlobalA: bigint;
  feeGrowthGlobalB: bigint;
  liquidity: bigint;
};

function buildRow(
  s: Flat,
  wp: WhirlpoolData,
  decA: number,
  decB: number,
  arrays: Map<string, Awaited<ReturnType<typeof fetchAllMaybeTickArray>>[number]>,
  tickKey: (pool: string, tick: number, spacing: number) => string,
  models: Map<string, { ok: true; v: ModelInputs } | { ok: false; reason: string }>,
): PositionRow {
  const d = s.data;
  const cfg = findPool(d.whirlpool);
  const flipped = !!cfg?.flipped;
  const warnings: string[] = [];
  const pOrca = priceFromSqrtX64(wp.sqrtPrice, decA, decB);
  const or = orient(flipped, pOrca, d.tickLowerIndex, d.tickUpperIndex, decA, decB);
  const A = tokenInfo(wp.tokenMintA, decA);
  const B = tokenInfo(wp.tokenMintB, decB);
  const [base, quote] = flipped ? [B, A] : [A, B];
  const pick = <T,>(a: T, b: T): [T, T] => (flipped ? [b, a] : [a, b]); // (Orca A, Orca B) -> (base, quote)

  // Token amounts now: Orca SDK quote at the pool's current sqrt price (exact integers, no slippage).
  const q = decreaseLiquidityQuote(d.liquidity, 0, wp.sqrtPrice, d.tickLowerIndex, d.tickUpperIndex);
  const [baseRaw, quoteRaw] = pick(q.tokenEstA, q.tokenEstB);

  // Fees: recorded fee_owed plus fees accrued since the last update.
  const [oweBase, oweQuote] = pick(d.feeOwedA, d.feeOwedB);
  let feeA = d.feeOwedA;
  let feeB = d.feeOwedB;
  let pendingIncluded = false;
  let feeNote = "";
  if (d.liquidity === 0n) {
    pendingIncluded = true; // zero liquidity accrues nothing since the last update
    feeNote = "Position has no liquidity: nothing accrues; only fee_owed recorded on the position.";
  } else {
    const lo = arrays.get(tickKey(d.whirlpool, d.tickLowerIndex, wp.tickSpacing));
    const hi = arrays.get(tickKey(d.whirlpool, d.tickUpperIndex, wp.tickSpacing));
    try {
      if (!lo?.exists || !hi?.exists) throw new Error("tick array not found");
      const lt = lo.data.ticks[getTickIndexInArray(d.tickLowerIndex, getTickArrayStartTickIndex(d.tickLowerIndex, wp.tickSpacing), wp.tickSpacing)];
      const ut = hi.data.ticks[getTickIndexInArray(d.tickUpperIndex, getTickArrayStartTickIndex(d.tickUpperIndex, wp.tickSpacing), wp.tickSpacing)];
      const fq = collectFeesQuote(wp as never, d as never, lt as never, ut as never);
      feeA = fq.feeOwedA;
      feeB = fq.feeOwedB;
      pendingIncluded = true;
      feeNote = "Includes fee_owed recorded on the position and fees accrued since its last update (SDK collectFeesQuote). Token-2022 transfer fees and rewards are not included.";
    } catch {
      feeNote = "Pending fees since the last update not included (tick data unavailable); showing fee_owed recorded on the position only.";
      warnings.push("pending fees not included");
    }
  }
  const [feeBase, feeQuote] = pick(feeA, feeB);

  // USD only where a snapshot price exists (curated pools).
  const m = cfg ? models.get(cfg.address) : undefined;
  const quoteUsd = m?.ok && Number.isFinite(m.v.quoteUsd) && m.v.quoteUsd > 0 ? m.v.quoteUsd : null;
  const baseReal = rawToReal(baseRaw, base.decimals);
  const quoteReal = rawToReal(quoteRaw, quote.decimals);
  const valueQuote = fin(baseReal * or.P + quoteReal);
  const feeBaseReal = rawToReal(feeBase, base.decimals);
  const feeQuoteReal = rawToReal(feeQuote, quote.decimals);
  const feesUsd = quoteUsd !== null ? fin((feeBaseReal * or.P + feeQuoteReal) * quoteUsd) : null;

  let model: ModelEstimate;
  if (!cfg) model = { status: "not-modeled", reason: NOT_CURATED };
  else if (!m || !m.ok) model = { status: "n/a", label: "MODEL ESTIMATE", reason: m && !m.ok ? m.reason : "n/a: board snapshot unavailable" };
  else model = modelForRange(m.v, or.P, or.lo, or.hi, d.liquidity);

  const ell = liquidityToReal(d.liquidity, decA, decB);
  const rows = d.liquidity > 0n ? whatIf(ell, or.P, or.lo, or.hi, quoteUsd) : null;
  return {
    positionMint: d.positionMint,
    positionAddress: s.address,
    pool: d.whirlpool,
    poolName: cfg?.name ?? null,
    curated: !!cfg,
    bundled: s.bundled,
    tokenProgram: s.tokenProgram,
    closeSupported: !s.bundled,
    closeUnsupportedReason: s.bundled ? "Bundled positions are closed with a different instruction (close_bundled_position). Closing them is not built here yet." : null,
    orientation: cfg ? "CoinGecko orientation (quote per base) from the curated pool list" : "Orca token order: price is token B per token A",
    flipped,
    base,
    quote,
    tickLower: d.tickLowerIndex,
    tickUpper: d.tickUpperIndex,
    tickCurrent: wp.tickCurrentIndex,
    tickSpacing: wp.tickSpacing,
    price: fin(or.P),
    range: { lo: fin(or.lo), hi: fin(or.hi) },
    state: classifyState(wp.tickCurrentIndex, d.tickLowerIndex, d.tickUpperIndex, flipped),
    liquidityRaw: d.liquidity.toString(),
    amounts: { base: amt(baseRaw, base.decimals), quote: amt(quoteRaw, quote.decimals), source: "Orca SDK decreaseLiquidityQuote at the current pool price (slippage 0)" },
    valueQuote,
    valueUsd: quoteUsd !== null && valueQuote !== null ? fin(valueQuote * quoteUsd) : null,
    valueUsdNote: quoteUsd !== null ? `value in ${quote.symbol} x the quote-token USD price from the board snapshot (CoinGecko)` : "n/a: USD price only exists for curated pools",
    fees: { base: amt(feeBase, base.decimals), quote: amt(feeQuote, quote.decimals), usd: feesUsd, recordedOwed: { base: amt(oweBase, base.decimals), quote: amt(oweQuote, quote.decimals) }, pendingIncluded, note: feeNote },
    model,
    whatIf: rows
      ? { basis: WHATIF_BASIS, rows, reason: null }
      : { basis: WHATIF_BASIS, rows: null, reason: "n/a: the position holds no liquidity" },
    warnings,
  };
}

/** A position whose pool could not be read: identity only, every derived number is n/a. */
function unavailableRow(s: Flat, reason: string): PositionRow {
  const na: Amount = { raw: "0", amount: null };
  const tok: TokenInfo = { mint: "", symbol: "n/a", decimals: 0 };
  return {
    positionMint: s.data.positionMint,
    positionAddress: s.address,
    pool: s.data.whirlpool,
    poolName: null,
    curated: !!findPool(s.data.whirlpool),
    bundled: s.bundled,
    tokenProgram: s.tokenProgram,
    closeSupported: false,
    closeUnsupportedReason: `n/a: ${reason}`,
    orientation: "n/a",
    flipped: false,
    base: tok,
    quote: tok,
    tickLower: s.data.tickLowerIndex,
    tickUpper: s.data.tickUpperIndex,
    tickCurrent: 0,
    tickSpacing: 0,
    price: null,
    range: { lo: null, hi: null },
    state: "unknown",
    liquidityRaw: s.data.liquidity.toString(),
    amounts: { base: na, quote: na, source: `n/a: ${reason}` },
    valueQuote: null,
    valueUsd: null,
    valueUsdNote: `n/a: ${reason}`,
    fees: { base: na, quote: na, usd: null, recordedOwed: { base: na, quote: na }, pendingIncluded: false, note: `n/a: ${reason}` },
    model: { status: "n/a", label: "MODEL ESTIMATE", reason: `n/a: ${reason}` },
    whatIf: { basis: WHATIF_BASIS, rows: null, reason: `n/a: ${reason}` },
    warnings: [reason],
  };
}
