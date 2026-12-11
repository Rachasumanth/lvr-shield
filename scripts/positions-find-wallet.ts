// Find real public wallets that currently hold Orca Whirlpool positions, from chain data only (read-only; never signs or sends).
// Usage: tsx --env-file=.env.local scripts/positions-find-wallet.ts [poolAddress ...]
// For each pool: list its positions with liquidity, find the current holder of the position NFT (token account owner),
// keep holders that are plain wallets (System-owned), then check them with fetchPositionsForOwner.
import { address } from "@solana/kit";
import { fetchPositionsForOwner, fetchPositionsInWhirlpool } from "@orca-so/whirlpools";
import { fetchWhirlpool } from "../src/lib/orca";
import { findPool, POOLS } from "../src/lib/pools";
import { pacedKitRpc, rpcCall, scrubSecrets } from "../src/lib/simulate";
import { classifyState } from "../src/lib/positions";

const pools = process.argv.slice(2).length ? process.argv.slice(2) : ["C1MgLojNLWBKADvu9BHdtgzz1oZX4dZ5zGdGcgvvW8Wz", "8erNF5u3CHrqZJXtkfY8CjSxFYF1yqHmN8uDbAhk6tWM", "6R4r93V5fcMzc13CL2enEepDSYcr4Qx3ptZBDwudTXCo"];

async function holderOf(mint: string): Promise<string | null> {
  const big = await rpcCall<{ value: { address: string; amount: string }[] }>("getTokenLargestAccounts", [mint, { commitment: "confirmed" }]);
  const top = big.value.find((v) => v.amount === "1");
  if (!top) return null;
  const acc = await rpcCall<{ value: { data: { parsed?: { info?: { owner?: string } } } } | null }>("getAccountInfo", [top.address, { encoding: "jsonParsed", commitment: "confirmed" }]);
  return acc.value?.data?.parsed?.info?.owner ?? null;
}
async function isPlainWallet(a: string): Promise<boolean> {
  const r = await rpcCall<{ value: { owner: string } | null }>("getAccountInfo", [a, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 0 } }]);
  return !!r.value && r.value.owner === "11111111111111111111111111111111";
}

async function main() {
  const rpc = pacedKitRpc();
  const seen = new Set<string>();
  for (const pool of pools) {
    const cfg = findPool(pool);
    console.log(`\n== ${cfg?.name ?? pool} (${cfg ? "curated" : "not curated"})`);
    const wp = await fetchWhirlpool(pool);
    const all = (await fetchPositionsInWhirlpool(rpc as never, address(pool))).filter((p) => p.data.liquidity > 0n);
    const inRange = all.filter((p) => classifyState(wp.tickCurrentIndex, p.data.tickLowerIndex, p.data.tickUpperIndex) === "in-range");
    console.log(`positions with liquidity: ${all.length}, in range now: ${inRange.length}`);
    const cands = [...inRange.slice(0, 12), ...all.filter((p) => !inRange.includes(p)).slice(0, 4)];
    for (const c of cands) {
      try {
        const holder = await holderOf(c.data.positionMint as string);
        if (!holder || seen.has(holder)) continue;
        seen.add(holder);
        if (!(await isPlainWallet(holder))) {
          console.log(`  skip ${holder}: not a plain system wallet (program/PDA custody)`);
          continue;
        }
        const pos = await fetchPositionsForOwner(rpc as never, address(holder));
        const flat = pos.flatMap((p) => (p.isPositionBundle ? p.positions : [p]));
        const curated = flat.filter((p) => findPool(p.data.whirlpool as string)).length;
        console.log(`  wallet ${holder}: ${flat.length} position(s), ${curated} in curated pools, positionMint of this candidate ${c.data.positionMint}`);
      } catch (e) {
        console.log(`  error: ${scrubSecrets((e as Error).message).slice(0, 150)}`);
      }
    }
  }
  void POOLS;
}
main().catch((e) => {
  console.error(scrubSecrets((e as Error).message));
  process.exit(1);
});
