// Read-only end-to-end check of "My positions" against a real public wallet (chain data only; never signs or sends).
// Usage: tsx --env-file=.env.local scripts/positions-check.ts <owner> [positionMint]
//  1. Lists positions through the same code as GET /api/positions.
//  2. Cross-checks, per position: token amounts (SDK decreaseLiquidityQuote) vs the model's composition(), and our uncollected
//     fees vs the SDK's own harvest quote (the feesQuote returned by closePositionInstructions).
//  3. For one position, builds the close transaction with the owner as fee payer and simulates it server-side
//     (simulateTransaction, sigVerify false, blockhash replaced). Nothing is signed or sent.
import { composition } from "../src/lib/lvr";
import { liquidityToReal } from "../src/lib/positions";
import { loadPositions } from "../src/lib/positionsLoad";
import { simulateBase64, scrubSecrets } from "../src/lib/simulate";
import { stageClosePosition } from "../src/lib/stage";

const [owner, wantMint] = process.argv.slice(2);
if (!owner) throw new Error("usage: positions-check.ts <owner> [positionMint]");

async function main() {
  const res = await loadPositions(owner);
  console.log(`positions: total ${res.total}, shown ${res.shown}, truncated ${res.truncated}`);
  for (const p of res.positions) {
    const dec = { a: p.base.decimals, b: p.quote.decimals };
    // composition() works in presentation orientation with ell from the raw liquidity (A/B decimals are symmetric in the product).
    const ell = liquidityToReal(BigInt(p.liquidityRaw), dec.a, dec.b);
    const c = composition(ell, p.price as number, p.range.lo as number, p.range.hi as number);
    const relB = Math.abs(c.base - (p.amounts.base.amount as number)) / Math.max(1e-12, p.amounts.base.amount as number);
    const relQ = Math.abs(c.quote - (p.amounts.quote.amount as number)) / Math.max(1e-12, p.amounts.quote.amount as number);
    console.log(`- ${p.poolName ?? p.pool.slice(0, 6)} ${p.state} mint ${p.positionMint.slice(0, 6)}: SDK base ${p.amounts.base.amount} vs composition ${c.base.toPrecision(8)} (rel diff ${relB.toExponential(1)}); quote ${p.amounts.quote.amount} vs ${c.quote.toPrecision(8)} (rel diff ${relQ.toExponential(1)})`);
    if (p.closeSupported && BigInt(p.liquidityRaw) > 0n) {
      const staged = await stageClosePosition(p.positionMint, owner, 100);
      const fq = (staged.details.feesQuote ?? {}) as { feeOwedA?: string; feeOwedB?: string };
      console.log(`    fees ours (A/B raw): base ${p.fees.base.raw} quote ${p.fees.quote.raw} | SDK harvest quote feeOwedA ${fq.feeOwedA} feeOwedB ${fq.feeOwedB} (A/B are Orca order; flipped pools swap)`);
    }
  }
  const target = res.positions.find((p) => (wantMint ? p.positionMint === wantMint : p.closeSupported && BigInt(p.liquidityRaw) > 0n && p.state === "in-range" && p.curated)) ?? res.positions.find((p) => p.closeSupported);
  if (!target) return console.log("no closable position");
  console.log(`\nclose simulation for ${target.poolName ?? target.pool} position ${target.positionMint}, fee payer and owner ${owner}`);
  const staged = await stageClosePosition(target.positionMint, owner, 100);
  const sim = await simulateBase64(staged.base64Unsigned, staged.decoded);
  console.log("kind:", staged.kind, "| instructions:", staged.instructionCount, "| requiresSignatureFrom:", staged.requiresSignatureFrom.join(","));
  console.log("err:", JSON.stringify(sim.err), "| ok:", sim.ok, "| unitsConsumed:", sim.unitsConsumed, "| accounts:", sim.accountsReferenced, "| slot:", sim.slot);
  console.log("decoded:", staged.decoded.instructions.map((i) => `${i.programName ?? i.program}:${i.name ?? "?"}`).join(" -> "));
  console.log("logs:", sim.logs.length, "lines");
  console.log("  first:", sim.logs[0]);
  console.log("  last:", sim.logs[sim.logs.length - 1]);
  if (process.env.SHOW_LOGS) console.log(sim.logs.join("\n"));
}
main().catch((e) => {
  console.error(scrubSecrets((e as Error).message));
  process.exit(1);
});
