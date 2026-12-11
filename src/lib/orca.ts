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
  feeRate: number; // hundredths of a basis point (1e-6)
  protocolFeeRate: number; // basis points of the fee
  liquidityRaw: bigint; // active L (raw units)
  sqrtPriceX64: bigint;
  tickCurrentIndex: number;
  tokenMintA: string;
  tokenMintB: string;
  tokenVaultA: string;
  tokenVaultB: string;
  decimalsA: number;
  decimalsB: number;
  slot: number;
};

// Whirlpool account layout (Anchor, 8-byte discriminator).
const OFF = { tickSpacing: 41, feeRate: 45, protocolFeeRate: 47, liquidity: 49, sqrtPrice: 65, tick: 81, mintA: 101, vaultA: 133, mintB: 181, vaultB: 213 };
export const WHIRLPOOL_ACCOUNT_SIZE = 653;

function u128(dv: DataView, off: number): bigint {
  return (dv.getBigUint64(off + 8, true) << 64n) | dv.getBigUint64(off, true);
}

export function decodeWhirlpool(address: string, data: Uint8Array, decimalsA: number, decimalsB: number, slot = 0): WhirlpoolState {
  if (data.length < WHIRLPOOL_ACCOUNT_SIZE) throw new Error(`Whirlpool account too small: ${data.length}`);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    address,
    tickSpacing: dv.getUint16(OFF.tickSpacing, true),
    feeRate: dv.getUint16(OFF.feeRate, true),
    protocolFeeRate: dv.getUint16(OFF.protocolFeeRate, true),
    liquidityRaw: u128(dv, OFF.liquidity),
    sqrtPriceX64: u128(dv, OFF.sqrtPrice),
    tickCurrentIndex: dv.getInt32(OFF.tick, true),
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
