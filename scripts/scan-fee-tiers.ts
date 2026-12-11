// Re-checks the Whirlpool fee-tier indices that src/lib/siblings.ts derives sibling PDAs from: reads the FeeTier (index = tick spacing, 44 bytes) and
// AdaptiveFeeTier (256 bytes; feeTierIndex at byte 40, tickSpacing at byte 42) accounts under Orca's main config and prints what exists.
// Run: npx tsx --env-file=.env.local scripts/scan-fee-tiers.ts
import { getFeeTierAddress } from "@orca-so/whirlpools-client";
import { FEE_TIER_INDICES } from "../src/lib/siblings";
import { getMultipleAccounts } from "../src/lib/orca";

const range = [...Array.from({ length: 600 }, (_, i) => i + 1), ...Array.from({ length: 600 }, (_, i) => 1024 + i), 32896];
const addrs = await Promise.all(range.map(async (i) => (await getFeeTierAddress(i))[0] as string));
const found: { index: number; kind: string; tickSpacing: number }[] = [];
for (let i = 0; i < addrs.length; i += 100) {
  const r = await getMultipleAccounts(addrs.slice(i, i + 100));
  r.accounts.forEach((a, k) => {
    if (!a) return;
    const dv = new DataView(a.data.buffer, a.data.byteOffset, a.data.byteLength);
    const adaptive = a.data.length > 44;
    found.push({ index: range[i + k], kind: adaptive ? "adaptive" : "static", tickSpacing: dv.getUint16(adaptive ? 42 : 40, true) });
  });
}
console.table(found);
const listed = new Set(FEE_TIER_INDICES);
const missing = found.filter((f) => !listed.has(f.index));
const extra = [...listed].filter((i) => !found.some((f) => f.index === i));
console.log(missing.length || extra.length ? `MISMATCH: on-chain but not in siblings.ts: ${JSON.stringify(missing)}; in siblings.ts but not on-chain: ${JSON.stringify(extra)}` : `OK: ${found.length} fee tiers on-chain, all in FEE_TIER_INDICES`);
