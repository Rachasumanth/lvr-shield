import { getOracleAddress, getOracleDecoder } from "@orca-so/whirlpools-client";
import type { Address } from "@solana/kit";
import { config, TTL, WHIRLPOOL_PROGRAM_ID } from "./config";
import { cached } from "./cache";
import { POOLS } from "./pools";

// bs58 encode for 32-byte keys (no extra dependency).
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) {
    s = ALPHABET[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) s = "1" + s;
    else break;
  }
  return s;
}

export type WhirlpoolState = {
  address: string;
  tickSpacing: number;
  /** u16 at byte 43. Equals tickSpacing for a static-fee pool; 1024 + tickSpacing (or any other value) for an adaptive-fee pool (Orca: `fee_tier_index != tick_spacing`). */
  feeTierIndexSeed: number;
  /** True when the pool was initialized with an adaptive fee tier. Then `feeRate` is only the BASE (static) component. */
  adaptive: boolean;
  feeRate: number; // hundredths of a basis point (1e-6). For adaptive pools this is the base fee only.
  /** The static fee rate (same as `feeRate`; named for what it is on adaptive pools). */
  baseFeeRate: number;
  protocolFeeRate: number; // basis points of the fee
  liquidityRaw: bigint; // active L (raw units)
  sqrtPriceX64: bigint;
  tickCurrentIndex: number;
  /** Q64.64 u128, byte 165: cumulative LP fee in token A (raw units) per unit of raw liquidity, net of the protocol share. Wraps modulo 2^128. */
  feeGrowthGlobalA: bigint;
  /** Same for token B, byte 245. */
  feeGrowthGlobalB: bigint;
  tokenMintA: string;
  tokenMintB: string;
  tokenVaultA: string;
  tokenVaultB: string;
  decimalsA: number;
  decimalsB: number;
  slot: number;
};

// Whirlpool account layout (Anchor, 8-byte discriminator).
const OFF = { tickSpacing: 41, feeTierIndexSeed: 43, feeRate: 45, protocolFeeRate: 47, liquidity: 49, sqrtPrice: 65, tick: 81, mintA: 101, vaultA: 133, feeGrowthA: 165, mintB: 181, vaultB: 213, feeGrowthB: 245 };
export const WHIRLPOOL_ACCOUNT_SIZE = 653;

function u128(dv: DataView, off: number): bigint {
  return (dv.getBigUint64(off + 8, true) << 64n) | dv.getBigUint64(off, true);
}

export function decodeWhirlpool(address: string, data: Uint8Array, decimalsA: number, decimalsB: number, slot = 0): WhirlpoolState {
  if (data.length < WHIRLPOOL_ACCOUNT_SIZE) throw new Error(`Whirlpool account too small: ${data.length}`);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const tickSpacing = dv.getUint16(OFF.tickSpacing, true);
  const feeTierIndexSeed = dv.getUint16(OFF.feeTierIndexSeed, true);
  const feeRate = dv.getUint16(OFF.feeRate, true);
  return {
    address,
    tickSpacing,
    feeTierIndexSeed,
    adaptive: feeTierIndexSeed !== tickSpacing,
    feeRate,
    baseFeeRate: feeRate,
    protocolFeeRate: dv.getUint16(OFF.protocolFeeRate, true),
    liquidityRaw: u128(dv, OFF.liquidity),
    sqrtPriceX64: u128(dv, OFF.sqrtPrice),
    tickCurrentIndex: dv.getInt32(OFF.tick, true),
    feeGrowthGlobalA: u128(dv, OFF.feeGrowthA),
    feeGrowthGlobalB: u128(dv, OFF.feeGrowthB),
    tokenMintA: base58(data.subarray(OFF.mintA, OFF.mintA + 32)),
    tokenMintB: base58(data.subarray(OFF.mintB, OFF.mintB + 32)),
    tokenVaultA: base58(data.subarray(OFF.vaultA, OFF.vaultA + 32)),
    tokenVaultB: base58(data.subarray(OFF.vaultB, OFF.vaultB + 32)),
    decimalsA,
    decimalsB,
    slot,
  };
}

// RPC accounting (per process): every HTTP request to the RPC endpoint, retries included, so a cold board load can be audited.
const gs = globalThis as unknown as { __lvrRpcStats?: Record<string, number> };
const rpcCounts: Record<string, number> = (gs.__lvrRpcStats ??= {});
export const rpcStats = () => ({ ...rpcCounts });

async function rpc<T>(method: string, params: unknown[], attempt = 0): Promise<T> {
  rpcCounts[method] = (rpcCounts[method] ?? 0) + 1;
  const res = await fetch(config.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    cache: "no-store",
  });
  const text = await res.text();
  let j: { result?: T; error?: { message: string } };
  try {
    j = JSON.parse(text);
  } catch {
    j = { error: { message: `HTTP ${res.status}` } };
  }
  // The shared RPC endpoint rate-limits bursts (the board reads ~15 accounts at once): back off and retry instead of failing the pool.
  if ((res.status === 429 || /rate limit|too many requests/i.test(j.error?.message ?? "")) && attempt < 4) {
    await new Promise((r) => setTimeout(r, 300 * 2 ** attempt + Math.random() * 200));
    return rpc<T>(method, params, attempt + 1);
  }
  if (j.error) throw new Error(`RPC ${method}: ${j.error.message}`);
  return j.result as T;
}

type AcctInfo = { context: { slot: number }; value: { data: [string, string]; owner: string } | null };
async function getAccount(address: string): Promise<{ data: Uint8Array; owner: string; slot: number }> {
  const r = await rpc<AcctInfo>("getAccountInfo", [address, { encoding: "base64", commitment: "confirmed" }]);
  if (!r.value) throw new Error(`Account not found: ${address}`);
  return { data: new Uint8Array(Buffer.from(r.value.data[0], "base64")), owner: r.value.owner, slot: r.context.slot };
}

export type RawAccount = { data: Uint8Array; owner: string } | null;
/** One getMultipleAccounts call (max 100 addresses): all accounts are read at the same slot, so the pool and its tick arrays are mutually consistent. */
export async function getMultipleAccounts(addresses: string[]): Promise<{ slot: number; accounts: RawAccount[] }> {
  if (addresses.length === 0) return { slot: 0, accounts: [] };
  if (addresses.length > 100) throw new Error("getMultipleAccounts accepts at most 100 addresses");
  const r = await rpc<{ context: { slot: number }; value: ({ data: [string, string]; owner: string } | null)[] }>("getMultipleAccounts", [addresses, { encoding: "base64", commitment: "confirmed" }]);
  return { slot: r.context.slot, accounts: r.value.map((v) => (v ? { data: new Uint8Array(Buffer.from(v.data[0], "base64")), owner: v.owner } : null)) };
}

// Mint decimals never change, and the curated pools were verified against the chain (scripts/verify-pools.ts), so the known mints
// need no RPC call. This keeps a cold board load to ~15 getAccountInfo calls, under the public RPC's per-method rate limit.
const KNOWN_DECIMALS = new Map<string, number>(POOLS.flatMap((p) => [[p.base.mint, p.base.decimals], [p.quote.mint, p.quote.decimals]] as [string, number][]));

async function mintDecimals(mint: string): Promise<number> {
  const known = KNOWN_DECIMALS.get(mint);
  if (known !== undefined) return known;
  return cached(`mintdec:${mint}`, TTL.static, async () => {
    const a = await getAccount(mint);
    return a.data[44]; // SPL Mint layout: decimals at byte 44 (also valid for Token-2022)
  });
}

/** Live onchain Whirlpool state via Solana RPC (active tick, tick spacing, active liquidity L). */
export function fetchWhirlpool(address: string): Promise<WhirlpoolState> {
  return cached(`wp:${address}`, TTL.onchain, async () => {
    const acct = await getAccount(address);
    if (acct.owner !== WHIRLPOOL_PROGRAM_ID) throw new Error(`${address} is not owned by the Orca Whirlpool program (owner ${acct.owner})`);
    const raw = decodeWhirlpool(address, acct.data, 0, 0, acct.slot);
    const [dA, dB] = await Promise.all([mintDecimals(raw.tokenMintA), mintDecimals(raw.tokenMintB)]);
    return { ...raw, decimalsA: dA, decimalsB: dB };
  });
}

// ---------- Price / tick math ----------
export const Q64 = 2 ** 64;

/** Decimal-adjusted price of A in units of B (quote = B). */
export function priceFromSqrtX64(sqrtPriceX64: bigint, decA: number, decB: number): number {
  const s = Number(sqrtPriceX64) / Q64;
  return s * s * 10 ** (decA - decB);
}
export const priceFromTick = (tick: number, decA: number, decB: number) => 1.0001 ** tick * 10 ** (decA - decB);
export const tickFromPrice = (price: number, decA: number, decB: number) => Math.log(price / 10 ** (decA - decB)) / Math.log(1.0001);

/** Active liquidity in real (decimal-adjusted) units so that y = L*sqrt(P) is in quote units. */
export const liquidityReal = (liquidityRaw: bigint, decA: number, decB: number) => Number(liquidityRaw) / 10 ** ((decA + decB) / 2);

export const MIN_TICK = -443636;
export const MAX_TICK = 443636;
export function alignTick(tick: number, spacing: number, mode: "down" | "up"): number {
  const q = tick / spacing;
  const t = (mode === "down" ? Math.floor(q) : Math.ceil(q)) * spacing;
  return Math.max(Math.ceil(MIN_TICK / spacing) * spacing, Math.min(Math.floor(MAX_TICK / spacing) * spacing, t));
}


// ---------- Adaptive-fee Oracle account ----------
// Orca adaptive-fee pools have an Oracle PDA (seeds ["oracle", whirlpool] under the Whirlpool program). Its constants and variables give the
// adaptive component of the fee. Orca program (manager/fee_rate_manager.rs, compute_adaptive_fee_rate):
//   crossed = volatility_accumulator * tick_group_size
//   adaptive_fee_rate = ceil( adaptive_fee_control_factor * crossed^2 / (100_000 * 10_000^2) ), capped at FEE_RATE_HARD_LIMIT (100_000 = 10%)
//   total fee rate = static (base) fee rate + adaptive_fee_rate, capped at the hard limit; units are 1e-6 of the trade size.
export const ADAPTIVE_FEE_CONTROL_FACTOR_DENOMINATOR = 100_000n;
export const VOLATILITY_ACCUMULATOR_SCALE_FACTOR = 10_000n;
export const FEE_RATE_HARD_LIMIT = 100_000;

export type OracleState = {
  address: string;
  controlFactor: number;
  maxVolatilityAccumulator: number;
  tickGroupSize: number;
  filterPeriod: number;
  decayPeriod: number;
  reductionFactor: number;
  volatilityAccumulator: number;
  volatilityReference: number;
  tickGroupIndexReference: number;
  lastReferenceUpdateTimestamp: number; // unix seconds (block time of the last reference update)
  lastMajorSwapTimestamp: number;
};

export const MAX_REFERENCE_AGE_SEC = 3600;
export const REDUCTION_FACTOR_DENOMINATOR = 10_000;

/**
 * The adaptive fee a swap submitted at `nowSec` would pay if it stays inside the current tick group (what Orca's UI calls the current rate).
 * Mirrors the program: FeeRateManager::new -> AdaptiveFeeVariables::update_reference(tick_group_index, now), then update_volatility_accumulator:
 *   reference age > 3600 s                     -> reference reset to 0
 *   elapsed since max(last reference update, last major swap) < filter_period            -> reference unchanged (high-frequency trading)
 *   elapsed < decay_period                     -> reference = stored accumulator * reduction_factor / 10_000
 *   otherwise                                  -> reference reset to 0
 *   accumulator = min(reference + |tick_group_index_reference - tick_group_index| * 10_000, max_volatility_accumulator)
 * `tickCurrent` is the pool's current tick; tick_group_index = floor(tick / tick_group_size). Clock note: the program uses block time, `nowSec` is the
 * reader's clock, so a few seconds of skew can move the result across the 30 s filter edge.
 */
export function adaptiveFeeNext(o: OracleState, tickCurrent: number, nowSec: number): { accumulator: number; reference: number; rateE6: number; branch: "high-frequency" | "decay" | "reset" | "reference-expired" } {
  const tgi = Math.floor(tickCurrent / o.tickGroupSize);
  const maxTs = Math.max(o.lastReferenceUpdateTimestamp, o.lastMajorSwapTimestamp);
  const now = Math.max(nowSec, maxTs); // the program rejects a timestamp earlier than the stored ones
  let reference = o.volatilityReference;
  let refIndex = o.tickGroupIndexReference;
  let branch: "high-frequency" | "decay" | "reset" | "reference-expired";
  if (now - o.lastReferenceUpdateTimestamp > MAX_REFERENCE_AGE_SEC) {
    reference = 0;
    refIndex = tgi;
    branch = "reference-expired";
  } else {
    const elapsed = now - maxTs;
    if (elapsed < o.filterPeriod) branch = "high-frequency";
    else if (elapsed < o.decayPeriod) {
      refIndex = tgi;
      reference = Math.floor((o.volatilityAccumulator * o.reductionFactor) / REDUCTION_FACTOR_DENOMINATOR);
      branch = "decay";
    } else {
      refIndex = tgi;
      reference = 0;
      branch = "reset";
    }
  }
  const accumulator = Math.min(reference + Math.abs(refIndex - tgi) * Number(VOLATILITY_ACCUMULATOR_SCALE_FACTOR), o.maxVolatilityAccumulator);
  return { accumulator, reference, rateE6: adaptiveFeeRateFromOracle({ controlFactor: o.controlFactor, volatilityAccumulator: accumulator, tickGroupSize: o.tickGroupSize }), branch };
}

/** Adaptive fee component in 1e-6 units: the volatility accumulator value stored on-chain after the most recent swap, run through Orca's formula. */
export function adaptiveFeeRateFromOracle(o: Pick<OracleState, "controlFactor" | "volatilityAccumulator" | "tickGroupSize">): number {
  const crossed = BigInt(o.volatilityAccumulator) * BigInt(o.tickGroupSize);
  const num = BigInt(o.controlFactor) * crossed * crossed;
  const den = ADAPTIVE_FEE_CONTROL_FACTOR_DENOMINATOR * VOLATILITY_ACCUMULATOR_SCALE_FACTOR * VOLATILITY_ACCUMULATOR_SCALE_FACTOR;
  const rate = (num + den - 1n) / den; // ceil division
  return Number(rate > BigInt(FEE_RATE_HARD_LIMIT) ? BigInt(FEE_RATE_HARD_LIMIT) : rate);
}

export const oracleAddressFor = async (whirlpool: string): Promise<string> => (await getOracleAddress(whirlpool as Address))[0] as string;

export function decodeOracleAccount(address: string, data: Uint8Array): OracleState {
  const o = getOracleDecoder().decode(data);
  const c = o.adaptiveFeeConstants;
  const v = o.adaptiveFeeVariables;
  return {
    address,
    controlFactor: c.adaptiveFeeControlFactor,
    maxVolatilityAccumulator: c.maxVolatilityAccumulator,
    tickGroupSize: c.tickGroupSize,
    filterPeriod: c.filterPeriod,
    decayPeriod: c.decayPeriod,
    reductionFactor: c.reductionFactor,
    volatilityAccumulator: v.volatilityAccumulator,
    volatilityReference: v.volatilityReference,
    tickGroupIndexReference: v.tickGroupIndexReference,
    lastReferenceUpdateTimestamp: Number(v.lastReferenceUpdateTimestamp),
    lastMajorSwapTimestamp: Number(v.lastMajorSwapTimestamp),
  };
}
