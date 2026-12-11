// Cross-check of the Oracle-derived adaptive fee against Orca's public API (adaptiveFee.currentRate) for every adaptive curated pool.
// Run: npx tsx --env-file=.env.local scripts/check-adaptive.ts
import { adaptiveFeeNext, adaptiveFeeRateFromOracle, decodeOracleAccount, decodeWhirlpool, getMultipleAccounts, oracleAddressFor } from "../src/lib/orca";
import { POOLS } from "../src/lib/pools";

async function main() {
  const oracles = await Promise.all(POOLS.map((p) => oracleAddressFor(p.address)));
  const res = await getMultipleAccounts([...POOLS.map((p) => p.address), ...oracles]);
  const nowSec = Math.floor(Date.now() / 1000);
  for (let i = 0; i < POOLS.length; i++) {
    const cfg = POOLS[i];
    const wacc = res.accounts[i];
    const oacc = res.accounts[POOLS.length + i];
    if (!wacc) continue;
    const wp = decodeWhirlpool(cfg.address, wacc.data, 0, 0, res.slot);
    if (!wp.adaptive || !oacc) {
      console.log(cfg.name.padEnd(14), "static  seed", wp.feeTierIndexSeed, "spacing", wp.tickSpacing, "oracle", oacc ? "PRESENT?!" : "none", "base", wp.feeRate);
      continue;
    }
    const o = decodeOracleAccount(oracles[i], oacc.data);
    const next = adaptiveFeeNext(o, wp.tickCurrentIndex, nowSec);
    let orca: { currentRate?: number } | null = null;
    try {
      const j = (await (await fetch(`https://api.orca.so/v2/solana/pools/${cfg.address}`, { signal: AbortSignal.timeout(5000) })).json()) as { data: { adaptiveFee?: { currentRate?: number }; adaptiveFeeEnabled?: boolean } };
      orca = j.data.adaptiveFee ?? null;
    } catch {
      /* fail soft */
    }
    console.log(
      cfg.name.padEnd(14),
      `adaptive seed ${wp.feeTierIndexSeed} base ${wp.feeRate}e-6 | stored acc ${o.volatilityAccumulator} (rate ${adaptiveFeeRateFromOracle(o)}) | next acc ${next.accumulator} [${next.branch}] rate ${next.rateE6} | Orca API currentRate ${orca?.currentRate ?? "n/a"}`,
    );
  }
}
main();
