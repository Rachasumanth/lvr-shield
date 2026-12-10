// Read-only balance lookups for a wallet, through the server RPC.
import { address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { rpcCall } from "./simulate";
import { ATA_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "./decode";
import type { PoolCfg, TokenCfg } from "./pools";

const addressEncoder = getAddressEncoder();
export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const isNative = (t: TokenCfg) => t.mint === WSOL_MINT;

type AtaAccts = { value: ({ data: { parsed?: { info?: { tokenAmount?: { amount?: string } } } } | [string, string] } | null)[] };

/**
 * Raw balance of the owner's ASSOCIATED token account for `mint` (Token or Token-2022).
 * The Orca SDK moves funds through the ATA, so this is the balance the transaction can actually spend.
 * Tokens parked in a non-associated token account do not count (the transaction would fail with "insufficient funds").
 */
export async function ataBalanceRaw(owner: string, mint: string): Promise<bigint> {
  const seeds = (program: string) => [addressEncoder.encode(address(owner)), addressEncoder.encode(address(program)), addressEncoder.encode(address(mint))];
  const atas = await Promise.all([TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map(async (p) => (await getProgramDerivedAddress({ programAddress: address(ATA_PROGRAM), seeds: seeds(p) }))[0] as string));
  const r = await rpcCall<AtaAccts>("getMultipleAccounts", [atas, { encoding: "jsonParsed", commitment: "confirmed" }]);
  for (const a of r.value) {
    const amt = a && !Array.isArray(a.data) ? a.data.parsed?.info?.tokenAmount?.amount : undefined;
    if (amt !== undefined) return BigInt(amt);
  }
  return 0n;
}

export async function lamportsOf(owner: string): Promise<bigint> {
  const r = await rpcCall<{ value: number }>("getBalance", [owner, { commitment: "confirmed" }]);
  return BigInt(r.value);
}

export type PoolBalances = {
  owner: string;
  pool: string;
  lamports: string;
  tokens: { mint: string; symbol: string; decimals: number; raw: string; native: boolean }[];
};

export async function poolBalances(owner: string, cfg: PoolCfg): Promise<PoolBalances> {
  const toks = [cfg.base, cfg.quote];
  const [lam, ...raws] = await Promise.all([lamportsOf(owner), ...toks.map((t) => (isNative(t) ? Promise.resolve(0n) : ataBalanceRaw(owner, t.mint)))]);
  return {
    owner,
    pool: cfg.address,
    lamports: lam.toString(),
    tokens: toks.map((t, i) => ({ mint: t.mint, symbol: t.symbol, decimals: t.decimals, raw: (isNative(t) ? lam : raws[i]).toString(), native: isNative(t) })),
  };
}
