// "Simulate as a funded public wallet": finds a real mainnet wallet from chain data that holds enough SOL and both
// pool tokens, so a simulation exercises the real Orca program logic end to end. Read-only. We never hold or use its keys;
// a simulation with sigVerify=false needs no signature.
//
// How it is found (nothing is invented):
//   0. CoinGecko onchain top holders of each pool mint (cheap, no RPC quota). Candidates are only ever hints: everything is re-verified on chain below.
//   1. Fallback: recent confirmed transactions that touch the pool's rarest token mint (then the pool itself) -> getSignaturesForAddress + getTransaction.
//      Their fee payers and the owners in the post-token-balances are real wallets that actively hold or trade these tokens.
//      (getTokenLargestAccounts is the textbook way, but many RPC plans, including this one, reject it with HTTP 429; it is tried last.)
//   2. Keep owners that are plain System-owned accounts (a fee payer must be) with enough SOL (getMultipleAccounts).
//   3. Verify the balances: it must hold both pool tokens in the required amounts (getTokenAccountsByOwner / getBalance).
import type { PoolCfg } from "./pools";
import { SYSTEM_PROGRAM } from "./decode";
import { config } from "./config";
import { rpcCall } from "./simulate";
import { isNative, lamportsOf, ataBalanceRaw } from "./walletBalances";

export type DemoNeed = { baseRaw: bigint; quoteRaw: bigint; lamports: bigint };
export type DemoWallet = { address: string; lamports: string; baseRaw: string; quoteRaw: string; foundAt: number };

const TTL_MS = 30 * 60_000;
const MAX_CANDIDATES = 40;
const g = globalThis as unknown as { __lvrDemoWallets?: Map<string, DemoWallet>; __lvrDemoInflight?: Map<string, Promise<DemoWallet>> };
const cache = (g.__lvrDemoWallets ??= new Map());
const inflight = (g.__lvrDemoInflight ??= new Map());

type Largest = { value: { address: string; amount: string }[] };
type Multi = { value: ({ owner: string; lamports: number; executable: boolean; space?: number; data: { parsed?: { info?: { owner?: string } } } | [string, string] } | null)[] };

const covers = (w: DemoWallet, n: DemoNeed) => BigInt(w.lamports) >= n.lamports && BigInt(w.baseRaw) >= n.baseRaw && BigInt(w.quoteRaw) >= n.quoteRaw;

/** Top holder wallets of a mint from the CoinGecko onchain API (Analyst plan). Hints only; verified on chain afterwards. */
async function cgHolders(mint: string): Promise<string[]> {
  if (!config.coingeckoKey) return [];
  try {
    const r = await fetch(`${config.coingeckoBase}/onchain/networks/solana/tokens/${mint}/top_holders?holders=10`, { headers: { "x-cg-pro-api-key": config.coingeckoKey, accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return [];
    const j = (await r.json()) as { data?: { attributes?: { holders?: { address?: string }[] } } };
    return (j.data?.attributes?.holders ?? []).map((h) => h.address).filter((a): a is string => typeof a === "string");
  } catch {
    return [];
  }
}

async function holderOwners(mint: string): Promise<string[]> {
  const top = await rpcCall<Largest>("getTokenLargestAccounts", [mint, { commitment: "confirmed" }]);
  const addrs = top.value.filter((a) => BigInt(a.amount) > 0n).map((a) => a.address);
  if (!addrs.length) return [];
  const accts = await rpcCall<Multi>("getMultipleAccounts", [addrs, { encoding: "jsonParsed", commitment: "confirmed" }]);
  const owners: string[] = [];
  for (const a of accts.value) {
    const o = a && !Array.isArray(a.data) ? a.data.parsed?.info?.owner : undefined;
    if (o && !owners.includes(o)) owners.push(o);
  }
  return owners;
}

type ParsedTx = { transaction: { message: { accountKeys: ({ pubkey: string } | string)[] } }; meta: { postTokenBalances?: { mint: string; owner?: string }[] } | null } | null;

/** Wallets seen in recent successful transactions that reference `source` (a mint or the pool): fee payers and token-balance owners of `mints`. */
async function activityOwners(source: string, mints: string[], sigLimit: number, offset: number, count: number): Promise<{ owners: string[]; exhausted: boolean }> {
  const sigs = await rpcCall<{ signature: string; err: unknown }[]>("getSignaturesForAddress", [source, { limit: sigLimit, commitment: "confirmed" }]);
  const slice = sigs.filter((s) => !s.err).slice(offset, offset + count);
  const txs = await Promise.all(slice.map((s) => rpcCall<ParsedTx>("getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]).catch(() => null)));
  const owners: string[] = [];
  const add = (o?: string) => o && !owners.includes(o) && owners.push(o);
  for (const t of txs) {
    if (!t) continue;
    const k0 = t.transaction.message.accountKeys[0];
    add(typeof k0 === "string" ? k0 : k0?.pubkey);
    for (const b of t.meta?.postTokenBalances ?? []) if (mints.includes(b.mint)) add(b.owner);
  }
  return { owners, exhausted: offset + count >= sigs.filter((s) => !s.err).length };
}

/** Plain System-owned wallets with at least `minLamports` (a PDA or program account cannot be a fee payer). */
async function systemWallets(cands: string[], minLamports: bigint): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < cands.length; i += 100) {
    const batch = cands.slice(i, i + 100);
    const r = await rpcCall<Multi>("getMultipleAccounts", [batch, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 0 } }]);
    r.value.forEach((a, k) => {
      if (a && a.owner === SYSTEM_PROGRAM && !a.executable && BigInt(a.lamports) >= minLamports) out.push(batch[k]);
    });
  }
  return out;
}

async function search(cfg: PoolCfg, need: DemoNeed): Promise<DemoWallet> {
  const real = [cfg.base, cfg.quote].filter((t) => !isNative(t));
  const mints = real.map((t) => t.mint);
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  // Rarest mint first (USDC activity is dominated by bots), then the pool itself.
  const sources = [...mints.filter((m) => m !== USDC), cfg.address, ...mints.filter((m) => m === USDC)];
  const seen = new Set<string>();
  let checked = 0;
  const tryCandidates = async (owners: string[]): Promise<DemoWallet | null> => {
    const fresh = owners.filter((o) => !seen.has(o));
    fresh.forEach((o) => seen.add(o));
    for (const address of (await systemWallets(fresh, need.lamports)).slice(0, 8)) {
      checked++;
      const [lamports, baseRaw, quoteRaw] = await Promise.all([lamportsOf(address), balanceOf(address, cfg.base, 0n), balanceOf(address, cfg.quote, 0n)]);
      const w: DemoWallet = { address, lamports: lamports.toString(), baseRaw: (isNative(cfg.base) ? lamports : baseRaw).toString(), quoteRaw: (isNative(cfg.quote) ? lamports : quoteRaw).toString(), foundAt: Date.now() };
      if (covers(w, need)) return w;
    }
    return null;
  };
  // 0. CoinGecko top holders, rarest mint first.
  for (const m of [...mints.filter((x) => x !== USDC), ...mints.filter((x) => x === USDC)]) {
    const w = await tryCandidates(await cgHolders(m));
    if (w) return w;
  }
  for (const src of sources) {
    for (let offset = 0; offset < 60 && checked < MAX_CANDIDATES; offset += 10) {
      const { owners, exhausted } = await activityOwners(src, mints, 70, offset, 10);
      const w = await tryCandidates(owners);
      if (w) return w;
      if (exhausted) break;
    }
  }
  // Last resort on RPC plans that allow it: the largest holders of each non-SOL mint.
  try {
    for (const m of mints) {
      const w = await tryCandidates(await holderOwners(m));
      if (w) return w;
    }
  } catch {
    /* method not available on this RPC plan */
  }
  throw new Error(`No funded public wallet found for ${cfg.name} that holds enough of both tokens right now (checked ${checked} candidate wallets from top holders and recent pool and token activity). Try a smaller deposit amount.`);
}

const balanceOf = (owner: string, t: PoolCfg["base"], fallback: bigint) => (isNative(t) ? Promise.resolve(fallback) : ataBalanceRaw(owner, t.mint));

/** The demo wallet for a pool (cached 30 min per pool; re-searched if the cached wallet no longer covers `need`). */
export async function pickDemoWallet(cfg: PoolCfg, need: DemoNeed): Promise<DemoWallet> {
  const hit = cache.get(cfg.address);
  if (hit && Date.now() - hit.foundAt < TTL_MS && covers(hit, need)) return hit;
  const key = `${cfg.address}:${need.baseRaw}:${need.quoteRaw}`;
  let p = inflight.get(key);
  if (!p) {
    p = search(cfg, need)
      .then((w) => {
        cache.set(cfg.address, w);
        return w;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}
