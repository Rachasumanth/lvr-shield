// Captures real on-chain account bytes (Whirlpool accounts and one Oracle account) into tests/fixtures/whirlpool-accounts.json.
// Run: npx tsx --env-file=.env.local scripts/capture-fixtures.ts
import { writeFileSync, mkdirSync } from "node:fs";
import { getOracleAddress } from "@orca-so/whirlpools-client";
import type { Address } from "@solana/kit";
import { POOLS } from "../src/lib/pools";

const WANT = ["SOL / USDC", "NVDAx / USDC", "TSLAx / USDC", "SPCXx / USDC"];
const rpcUrl = process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";

async function main() {
  const cfgs = WANT.map((n) => POOLS.find((p) => p.name === n)!);
  const oracles = await Promise.all(cfgs.map(async (c) => (await getOracleAddress(c.address as Address))[0] as string));
  const addrs = [...cfgs.map((c) => c.address), ...oracles];
  const res = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [addrs, { encoding: "base64", commitment: "confirmed" }] }) });
  const j = (await res.json()) as { result: { context: { slot: number }; value: ({ data: [string, string]; owner: string } | null)[] } };
  const out = {
    capturedAt: new Date().toISOString(),
    slot: j.result.context.slot,
    note: "Real mainnet account bytes (base64). Whirlpool accounts are 653 bytes; the Oracle account exists only for adaptive-fee pools.",
    accounts: addrs.map((a, i) => ({ address: a, kind: i < cfgs.length ? "whirlpool" : "oracle", pool: cfgs[i % cfgs.length].name, owner: j.result.value[i]?.owner ?? null, dataBase64: j.result.value[i]?.data[0] ?? null })),
  };
  mkdirSync("tests/fixtures", { recursive: true });
  writeFileSync("tests/fixtures/whirlpool-accounts.json", JSON.stringify(out, null, 1) + "\n");
  console.log("saved", out.accounts.map((a) => `${a.kind}:${a.pool}:${a.dataBase64 ? "ok" : "none"}`).join(" "));
}
main();
