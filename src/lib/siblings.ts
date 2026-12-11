// Same-pair sibling discovery by Whirlpool PDA (no CoinGecko listing needed to FIND a pool).
//
// An Orca Whirlpool address is a PDA: seeds ["whirlpool", whirlpoolsConfig, tokenMintA, tokenMintB, feeTierIndex (u16, little endian)] under the
// Whirlpool program, where tokenMintA / tokenMintB are in the order stored in the pool account (the program requires mintA < mintB, byte-wise).
// So the pools of one pair are the PDAs of the fee-tier indices below, fetched in ONE getMultipleAccounts call. Each account is then validated:
// owner, Anchor discriminator, whirlpoolsConfig (bytes 8..40), the two mints (101 / 181), and that its own fee_tier_index_seed (byte 43) equals the index it was derived from.
//
// Fee-tier indices (read from the chain, scripts/scan-fee-tiers.ts re-checks them):
//   static FeeTier accounts (index = tick spacing):   1, 2, 4, 8, 16, 64, 96, 128, 256, and 32896 (the "splash" full-range tier)
//   AdaptiveFeeTier accounts (indices 1025..1036):    NOT "1024 + tick spacing" in general. The index is a sequence number and the tick spacing is a field of
//                                                     the account: 1025 -> ts 64, 1026 -> 1, 1027 -> 2, 1028 -> 4, 1029 -> 8, 1030 -> 16, 1031 -> 96, 1032 -> 128,
//                                                     1033 -> 256, 1034 -> 32896, 1035 -> 16, 1036 -> 128. (1024 + ts holds only for ts 1, 2, 4, 8, 16 by coincidence of
//                                                     ordering and fails for 64, 96, 128, 256, and for the second ts-16 and ts-128 tiers.)
// Pricing is separate: TVL and 24h volume come from ONE cached CoinGecko pools/multi call; a pool CoinGecko does not index keeps NaN there, never an invented figure.
import { getWhirlpoolAddress, WhirlpoolDeployment, WHIRLPOOL_DISCRIMINATOR } from "@orca-so/whirlpools-client";
import type { Address } from "@solana/kit";
import { cg } from "./coingecko";
import type { Candle } from "./coingecko";
import { WHIRLPOOL_PROGRAM_ID } from "./config";
import { base58, decodeWhirlpool, getMultipleAccounts, type RawAccount, type WhirlpoolState, WHIRLPOOL_ACCOUNT_SIZE } from "./orca";

export const WHIRLPOOLS_CONFIG = "2LecshUwdy9xi7meFgHtFJQNSKk4KdTrcpvaB56dP2NQ";
export const STATIC_FEE_TIER_INDICES = [1, 2, 4, 8, 16, 64, 96, 128, 256, 32896] as const;
export const ADAPTIVE_FEE_TIER_INDICES = [1025, 1026, 1027, 1028, 1029, 1030, 1031, 1032, 1033, 1034, 1035, 1036] as const;
export const FEE_TIER_INDICES: readonly number[] = [...STATIC_FEE_TIER_INDICES, ...ADAPTIVE_FEE_TIER_INDICES];
export const SIBLING_MULTI_TTL_MS = 10 * 60_000; // the one CoinGecko pools/multi call is cached for 10 minutes
const CONFIG_OFFSET = 8;

export type Candidate = { feeTierIndex: number; address: string };

/** The PDA of one (mintA, mintB, feeTierIndex) under the given whirlpoolsConfig. mintA/mintB must be in the pool account's order. */
export async function whirlpoolPda(mintA: string, mintB: string, feeTierIndex: number, config: string = WHIRLPOOLS_CONFIG): Promise<string> {
  const dep = WhirlpoolDeployment.custom(WHIRLPOOL_PROGRAM_ID as Address, config as Address);
  return (await getWhirlpoolAddress(mintA as Address, mintB as Address, feeTierIndex, dep))[0] as string;
}

/** Orca's token order: the program requires mintA < mintB comparing the 32 raw bytes. Used by tests; the app takes the order from the curated pool's own account. */
export function orcaMintOrder(x: string, y: string): [string, string] {
  const bx = base58Decode(x);
  const by = base58Decode(y);
  for (let i = 0; i < 32; i++) if (bx[i] !== by[i]) return bx[i] < by[i] ? [x, y] : [y, x];
  return [x, y];
}
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const ch of s) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw new Error(`invalid base58 character in ${s}`);
    n = n * 58n + BigInt(v);
  }
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

export async function candidateAddresses(mintA: string, mintB: string, config: string = WHIRLPOOLS_CONFIG, indices: readonly number[] = FEE_TIER_INDICES): Promise<Candidate[]> {
  return Promise.all(indices.map(async (feeTierIndex) => ({ feeTierIndex, address: await whirlpoolPda(mintA, mintB, feeTierIndex, config) })));
}

export type OnChainSibling = {
  address: string;
  feeTierIndex: number; // the index the PDA was derived from (verified equal to the account's own fee_tier_index_seed)
  wp: WhirlpoolState; // decoded account (tick spacing, base fee, adaptive flag, L, sqrtPrice, tick, mints) at `slot`
};
export type SiblingSkip = { address: string; feeTierIndex: number | null; tickSpacing: number | null; feeRate: number | null; adaptive: boolean | null; reason: string };
export type Classified = { siblings: OnChainSibling[]; skipped: SiblingSkip[]; notInitialized: number };

const hasDiscriminator = (d: Uint8Array) => d.length >= 8 && WHIRLPOOL_DISCRIMINATOR.every((b, i) => d[i] === b);
export const configOf = (d: Uint8Array) => base58(d.subarray(CONFIG_OFFSET, CONFIG_OFFSET + 32));

/**
 * Keep only candidates that are initialized Whirlpool accounts of THIS pair under THIS config. `accounts[i]` belongs to `candidates[i]`.
 * A candidate whose account does not exist is simply an unused fee tier (counted, not listed). Anything that exists but fails a check is returned in `skipped` with the reason.
 */
export function classifyCandidates(i: { candidates: Candidate[]; accounts: RawAccount[]; mintA: string; mintB: string; config?: string; decA: number; decB: number; slot: number }): Classified {
  const config = i.config ?? WHIRLPOOLS_CONFIG;
  const siblings: OnChainSibling[] = [];
  const skipped: SiblingSkip[] = [];
  let notInitialized = 0;
  i.candidates.forEach((c, k) => {
    const a = i.accounts[k];
    const skip = (reason: string, wp?: WhirlpoolState) => skipped.push({ address: c.address, feeTierIndex: c.feeTierIndex, tickSpacing: wp?.tickSpacing ?? null, feeRate: wp?.feeRate ?? null, adaptive: wp ? wp.adaptive : null, reason });
    if (!a) {
      notInitialized++;
      return;
    }
    if (a.owner !== WHIRLPOOL_PROGRAM_ID) return skip(`owned by ${a.owner.slice(0, 8)}…, not the Orca Whirlpool program`);
    if (a.data.length < WHIRLPOOL_ACCOUNT_SIZE || !hasDiscriminator(a.data)) return skip("not a Whirlpool account (size or discriminator mismatch)");
    let wp: WhirlpoolState;
    try {
      wp = decodeWhirlpool(c.address, a.data, i.decA, i.decB, i.slot);
    } catch (e) {
      return skip(`undecodable Whirlpool account: ${(e as Error).message}`);
    }
    if (configOf(a.data) !== config) return skip(`belongs to whirlpoolsConfig ${configOf(a.data).slice(0, 8)}…, not Orca's main config`, wp);
    if (wp.tokenMintA !== i.mintA || wp.tokenMintB !== i.mintB) return skip("token mints differ from the pair", wp);
    if (wp.feeTierIndexSeed !== c.feeTierIndex) return skip(`account's fee_tier_index_seed ${wp.feeTierIndexSeed} differs from the PDA seed ${c.feeTierIndex}`, wp);
    siblings.push({ address: c.address, feeTierIndex: c.feeTierIndex, wp });
  });
  return { siblings, skipped, notInitialized };
}

export type Discovery = {
  config: string;
  configVerified: boolean; // whirlpoolsConfig read from the curated pool's own account equals WHIRLPOOLS_CONFIG
  pdaVerified: boolean; // the curated pool's address re-derived from (config, mintA, mintB, its own fee_tier_index_seed) equals its on-chain address
  candidates: number; // fee-tier PDAs derived (incl. the pool itself)
  notInitialized: number; // fee tiers with no pool account for this pair
  found: number; // other initialized Whirlpools of the pair
  slot: number;
  siblings: OnChainSibling[];
  skipped: SiblingSkip[];
};

/**
 * One getMultipleAccounts call for the curated pool + every candidate PDA. The curated pool's account is used to verify the config, the mint order and the PDA scheme
 * (if any check fails nothing is derived and the caller reports it instead of listing pools under a wrong config).
 */
export async function discoverSiblings(self: { address: string; mintA: string; mintB: string; decA: number; decB: number }): Promise<Discovery> {
  const cands = await candidateAddresses(self.mintA, self.mintB);
  const others = cands.filter((c) => c.address !== self.address);
  const res = await getMultipleAccounts([self.address, ...others.map((c) => c.address)]);
  const selfAcc = res.accounts[0];
  if (!selfAcc || selfAcc.owner !== WHIRLPOOL_PROGRAM_ID || !hasDiscriminator(selfAcc.data)) throw new Error("the curated pool account could not be read as a Whirlpool, so sibling PDAs cannot be verified");
  const config = configOf(selfAcc.data);
  const configVerified = config === WHIRLPOOLS_CONFIG;
  const selfWp = decodeWhirlpool(self.address, selfAcc.data, self.decA, self.decB, res.slot);
  const mintsOk = selfWp.tokenMintA === self.mintA && selfWp.tokenMintB === self.mintB;
  const rederived = await whirlpoolPda(selfWp.tokenMintA, selfWp.tokenMintB, selfWp.feeTierIndexSeed, config);
  const pdaVerified = rederived === self.address;
  if (!configVerified || !mintsOk || !pdaVerified) {
    throw new Error(`PDA check failed for the curated pool (config ${configVerified ? "ok" : `${config.slice(0, 8)}… differs`}, mints ${mintsOk ? "ok" : "differ"}, re-derived address ${pdaVerified ? "equal" : "differs"}); sibling discovery is not trusted`);
  }
  const k = classifyCandidates({ candidates: others, accounts: res.accounts.slice(1), mintA: self.mintA, mintB: self.mintB, config, decA: self.decA, decB: self.decB, slot: res.slot });
  return { config, configVerified, pdaVerified, candidates: cands.length, notInitialized: k.notInitialized, found: k.siblings.length, slot: res.slot, siblings: k.siblings, skipped: k.skipped };
}

// ---------- CoinGecko pricing of the siblings (ONE pools/multi call, 10 min cache) ----------
export type SiblingMarket = {
  address: string;
  tvlUsd: number;
  volume24hUsd: number;
  baseMint: string; // CoinGecko's base token (may be the reverse of the curated pool's orientation)
  quoteMint: string;
  baseTokenUsd: number;
  quoteTokenUsd: number;
};
type MultiResponse = {
  data: { id: string; attributes: { address: string; reserve_in_usd: string | null; base_token_price_usd: string | null; quote_token_price_usd: string | null; volume_usd: Record<string, string | null> }; relationships: { base_token: { data: { id: string } }; quote_token: { data: { id: string } } } }[];
};
const mintOf = (id: string) => id.replace(/^solana_/, "");

/** Parse CoinGecko pools/multi. A pool is "indexed" only when TVL and 24h volume are both real numbers; nothing else is returned for it. */
export function parseSiblingMarkets(body: MultiResponse | null | undefined): Map<string, SiblingMarket> {
  const out = new Map<string, SiblingMarket>();
  for (const d of body?.data ?? []) {
    const a = d.attributes;
    const tvl = a.reserve_in_usd == null ? NaN : Number(a.reserve_in_usd);
    const vol = a.volume_usd?.h24 == null ? NaN : Number(a.volume_usd.h24);
    if (!Number.isFinite(tvl) || !Number.isFinite(vol)) continue;
    out.set(a.address, {
      address: a.address,
      tvlUsd: tvl,
      volume24hUsd: vol,
      baseMint: mintOf(d.relationships.base_token.data.id),
      quoteMint: mintOf(d.relationships.quote_token.data.id),
      baseTokenUsd: Number(a.base_token_price_usd),
      quoteTokenUsd: Number(a.quote_token_price_usd),
    });
  }
  return out;
}

/** One GET /onchain/networks/solana/pools/multi/{addresses} (max 30 addresses, cached 10 min). The caller passes at most 30; extra addresses are not sent. */
export async function fetchSiblingMarkets(addresses: string[]): Promise<Map<string, SiblingMarket>> {
  const list = [...new Set(addresses)].sort().slice(0, 30);
  if (!list.length) return new Map();
  const body = await cg<MultiResponse>(`/onchain/networks/solana/pools/multi/${list.join(",")}`, SIBLING_MULTI_TTL_MS);
  return parseSiblingMarkets(body);
}

// ---------- Ranking ----------
export type Rankable = { address: string; indexed: boolean; volume24hUsd: number; tvlUsd: number; liquidityRaw: bigint };
/** CoinGecko-indexed pools first by 24h volume (ties by TVL); then on-chain-only pools with active liquidity by L; on-chain-only pools with L = 0 are dropped with a reason. */
export function rankSiblings<T extends Rankable>(items: T[], max: number): { kept: T[]; dropped: { item: T; reason: string }[] } {
  const live: T[] = [];
  const dropped: { item: T; reason: string }[] = [];
  for (const it of items) {
    if (!it.indexed && it.liquidityRaw === 0n) dropped.push({ item: it, reason: "not indexed by CoinGecko and zero active liquidity at the current price" });
    else live.push(it);
  }
  live.sort((a, b) => {
    if (a.indexed !== b.indexed) return a.indexed ? -1 : 1;
    if (a.indexed) return b.volume24hUsd - a.volume24hUsd || b.tvlUsd - a.tvlUsd;
    return a.liquidityRaw === b.liquidityRaw ? 0 : a.liquidityRaw > b.liquidityRaw ? -1 : 1;
  });
  const kept = live.slice(0, max);
  for (const it of live.slice(max)) dropped.push({ item: it, reason: `beyond the ${max}-row cap (siblings are ranked by 24h volume, CoinGecko-indexed first)` });
  return { kept, dropped };
}

// ---------- Candle orientation ----------
/**
 * CoinGecko may list a sibling with the opposite base/quote order from the curated pool (e.g. "USDC / SOL" next to "SOL / USDC"). Its OHLCV (currency=token) is then the
 * inverse price with volume in the curated pool's BASE token. Convert to the curated orientation: prices invert (high and low swap), and a candle's volume is
 * converted to curated-quote units at that candle's close (v_base x quote-per-base). Orientation-matching pools are returned unchanged.
 */
export function orientCandles(c5: Candle[], inverted: boolean): Candle[] {
  if (!inverted) return c5;
  return c5
    .filter((c) => c.o > 0 && c.h > 0 && c.l > 0 && c.c > 0)
    .map((c) => ({ t: c.t, o: 1 / c.o, h: 1 / c.l, l: 1 / c.h, c: 1 / c.c, v: c.v / c.c }));
}
