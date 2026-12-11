// Model checks (run before trusting any displayed number):
//   npm run test:model-checks      ->  tsx --env-file=.env.local scripts/model-checks.ts
//  1. Numeric LVR (discrete definition) matches sigma^2 * L * sqrt(P) / 4 while in range.
//  2. Composition at the range edges: 100% base below the range, 100% quote above it, value continuous at both bounds,
//     and exactly 0 fees and 0 LVR out of range.
//  3. Range-width invariance for an INFINITESIMAL position: fee APR / LVR drag does not depend on range width. At finite size it does (dilution grows as the range narrows).
//     Break-even volume sets net yield to exactly 0.
//  4. Robust sigma beats the naive 5m sigma on a synthetic noisy series with a known true sigma.
//  4b. Effective liquidity: coverage == fee APR / LVR drag and the break-even volume uses L_eff (not the one-tick L); harmonic-mean arithmetic.
//  5. Live (needs .env.local): onchain Whirlpool state vs CoinGecko; robust vs naive vs reference sigma on SOL/USDC (values are reported,
//     a surprising market is not a failure, NaN is); downtime simulated vs replayed on the same horizon and sigma.
import { breakevenVolumeQuotePerYear, composition, divergenceSeries, replayDowntime, sigmaSet, simulateDowntime, subsampledSigma, yieldModel, SECONDS_PER_YEAR } from "../src/lib/lvr";
import { simulateLvrVsFormula } from "../src/lib/lvrSim";
import { fetchWhirlpool, priceFromSqrtX64, priceFromTick, liquidityReal } from "../src/lib/orca";
import { getPool, getPoolOhlcv, type Candle } from "../src/lib/coingecko";
import { referenceSeries } from "../src/lib/reference";
import { summarizeDivergence } from "../src/lib/lvr";
import { loadLiquidity } from "../src/lib/liquidity";
import { rpcStats } from "../src/lib/orca";
import { POOLS } from "../src/lib/pools";
import { spanStats, buildProfile } from "../src/lib/tickProfile";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`);
  if (!ok) failed++;
};
const info = (name: string, detail: string) => console.log(`INFO  ${name}  ${detail}`);

// 1. formula vs definition
const wide = simulateLvrVsFormula({ P0: 100, Pa: 50, Pb: 200, L: 1000, sigma: 0.8, years: 1 / 52, steps: 2016, paths: 300 });
check("in-range LVR: numeric within 5% of sigma^2*L*sqrt(P)/4", Math.abs(wide.ratio - 1) < 0.05, `ratio=${wide.ratio.toFixed(4)} out-of-range=${(wide.outOfRangeFraction * 100).toFixed(1)}%`);
const tight = simulateLvrVsFormula({ P0: 100, Pa: 95, Pb: 105, L: 1000, sigma: 0.8, years: 1 / 52, steps: 2016, paths: 300, seed: 9 });
check("tight range (frequent exits): numeric within 8% of formula-in-range-only", Math.abs(tight.ratio - 1) < 0.08, `ratio=${tight.ratio.toFixed(4)} out-of-range=${(tight.outOfRangeFraction * 100).toFixed(1)}% range-exits/path=${tight.flips.toFixed(1)}`);

// 2. composition at the range edges
const [Pa, Pb, L] = [90, 110, 500];
const below = composition(L, 80, Pa, Pb);
const above = composition(L, 120, Pa, Pb);
check("below range: 100% base, 0 quote", below.quote === 0 && below.base > 0 && below.state === "below-range");
check("above range: 100% quote, 0 base", above.base === 0 && above.quote > 0 && above.state === "above-range");
const eps = 1e-9;
check("value continuous at lower bound", Math.abs(composition(L, Pa + eps, Pa, Pb).value - composition(L, Pa - eps, Pa, Pb).value) < 1e-4);
check("value continuous at upper bound", Math.abs(composition(L, Pb - eps, Pa, Pb).value - composition(L, Pb + eps, Pa, Pb).value) < 1e-4);
const yIn = yieldModel({ P: 100, Pa, Pb, Lactive: 1e6, sigma: 0.8, feeRate: 0.0004, volumeQuotePerYear: 1e9 });
const yOut = yieldModel({ P: 120, Pa, Pb, Lactive: 1e6, sigma: 0.8, feeRate: 0.0004, volumeQuotePerYear: 1e9 });
check("in range: fees > 0 and LVR > 0", yIn.feeApr > 0 && yIn.lvrDrag > 0, `fee=${yIn.feeApr.toFixed(3)} lvr=${yIn.lvrDrag.toFixed(3)}`);
check("out of range: fees == 0 and LVR == 0", yOut.feeApr === 0 && yOut.lvrDrag === 0 && yOut.netApr === 0 && !yOut.inRange);
const dt = simulateDowntime(100, 99.9, 100.1, 0.8, 1);
check("simulated downtime for an extremely tight range is ~100%", dt.outOfRangeFraction > 0.9, `${(dt.outOfRangeFraction * 100).toFixed(1)}%`);

// 3. range-width invariance and break-even volume
const inp = { P: 100, Lactive: 1e6, sigma: 0.8, feeRate: 0.0004, protocolFeeRate: 1300, volumeQuotePerYear: 5e8 };
const ratios = [0.02, 0.05, 0.1, 0.25, 0.5, 0.99].map((w) => {
  const y = yieldModel({ ...inp, Pa: 100 * (1 - w), Pb: 100 * (1 + w) });
  return { w, ratio: y.feeApr / y.lvrDrag, net: y.netApr };
});
check("fee APR / LVR drag identical at every range width (±2% … ±99%), INFINITESIMAL position (at finite size it is not: see tests/sizing.test.ts)", ratios.every((r) => Math.abs(r.ratio - ratios[0].ratio) < 1e-9), `ratio=${ratios[0].ratio.toFixed(6)}`);
check("sign of net yield identical at every range width", ratios.every((r) => Math.sign(r.net) === Math.sign(ratios[0].net)));
const be = breakevenVolumeQuotePerYear(inp);
check("net yield is 0 at the break-even volume", Math.abs(yieldModel({ ...inp, Pa: 90, Pb: 110, volumeQuotePerYear: be }).netApr) < 1e-10, `V*=${be.toExponential(4)}`);

// 3b. effective liquidity on the fee side
{
  const b = { P: 100, Lactive: 5e6, Lfee: 8e6, sigma: 0.8, feeRate: 0.0004, protocolFeeRate: 1300, volumeQuotePerYear: 5e8 };
  const y = yieldModel({ ...b, Pa: 90, Pb: 110 });
  check("coverage == fee APR / LVR drag exactly with L_eff", Math.abs(y.volumeCoverage - y.feeApr / y.lvrDrag) < 1e-10, `coverage=${y.volumeCoverage.toFixed(6)}`);
  check("break-even volume = V * lvrPerL / feePerL (uses L_eff, not the one-tick L)", Math.abs(y.breakevenVolumeQuotePerYear / (b.volumeQuotePerYear * (y.lvrQuotePerYearPerL / y.feeQuotePerYearPerL)) - 1) < 1e-10);
  const p = buildProfile({ tickCurrent: 25, Lnow: 140n, arrays: [{ start: -880, ticks: [{ index: -100, net: 10n, gross: 10n }, { index: -50, net: 100n, gross: 100n }] }, { start: 0, ticks: [{ index: 0, net: 40n, gross: 40n }, { index: 20, net: -10n, gross: 10n }, { index: 50, net: -100n, gross: 100n }, { index: 100, net: -40n, gross: 40n }] }], coverage: { lo: -880, hi: 879 } });
  check("harmonic mean over ticks 0..29 (20 ticks at L=150, 10 at L=140) = 6300/43", p.ok && Math.abs(spanStats(p, 0, 29).hm - 6300 / 43) < 1e-9);
}

// 4. synthetic noisy series
{
  let seed = 4;
  const rnd = () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const g = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
  const TRUE = 0.8;
  let x = Math.log(100);
  const cs: Candle[] = [];
  for (let i = 0; i < 288 * 40; i++) {
    x += -0.5 * TRUE * TRUE * (300 / SECONDS_PER_YEAR) + TRUE * Math.sqrt(300 / SECONDS_PER_YEAR) * g();
    const c = Math.exp(x + 0.0015 * g());
    cs.push({ t: 1_700_000_000 + i * 300, o: c, h: c, l: c, c, v: 1 });
  }
  const r = subsampledSigma(cs, { sampleSec: 1800 }).sigma;
  const n = subsampledSigma(cs, { sampleSec: 300 }).sigma;
  check("synthetic noisy series: robust within 10% of true sigma, naive 5m biased upward", Math.abs(r / TRUE - 1) < 0.1 && n / TRUE > 1.2, `true=${TRUE} robust30m=${r.toFixed(3)} naive5m=${n.toFixed(3)}`);
}

// 5. live read-only mainnet checks (no transactions are sent)
if (process.env.SOLANA_RPC_URL && process.env.COINGECKO_API_KEY) {
  const addr = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"; // SOL/USDC
  const wp = await fetchWhirlpool(addr);
  const pSqrt = priceFromSqrtX64(wp.sqrtPriceX64, wp.decimalsA, wp.decimalsB);
  const lowerTick = Math.floor(wp.tickCurrentIndex / wp.tickSpacing) * wp.tickSpacing;
  const pLo = priceFromTick(lowerTick, wp.decimalsA, wp.decimalsB);
  const pHi = priceFromTick(lowerTick + wp.tickSpacing, wp.decimalsA, wp.decimalsB);
  const cg = await getPool(addr);
  const cgPrice = Number(cg.data.attributes.base_token_price_quote_token);
  check("live: sqrtPrice lies inside the active tick bounds", pSqrt >= pLo * 0.999999 && pSqrt <= pHi * 1.000001, `P=${pSqrt.toFixed(4)} in [${pLo.toFixed(4)}, ${pHi.toFixed(4)}] tick=${wp.tickCurrentIndex} spacing=${wp.tickSpacing}`);
  check("live: onchain price within 1% of CoinGecko pool price", Math.abs(pSqrt / cgPrice - 1) < 0.01, `onchain=${pSqrt.toFixed(4)} cg=${cgPrice.toFixed(4)}`);
  check("live: active L > 0", wp.liquidityRaw > 0n, `L_raw=${wp.liquidityRaw} L_real=${liquidityReal(wp.liquidityRaw, wp.decimalsA, wp.decimalsB).toExponential(4)} slot=${wp.slot}`);

  const c5 = await getPoolOhlcv(addr, { timeframe: "minute", aggregate: 5, lookbackDays: 7 });
  const ref7 = await referenceSeries({ baseCoinId: "wrapped-solana", quoteCoinId: "usd-coin" }, 7);
  const s = sigmaSet(c5, ref7, { from: c5[0].t, to: c5[c5.length - 1].t + 300 });
  check("live SOL/USDC: robust, 60m, naive and reference sigmas are all finite (no NaN)", [s.robust, s.robust60m, s.naive5m, s.reference].every(Number.isFinite), `robust30m=${s.robust.toFixed(3)} 60m=${s.robust60m.toFixed(3)} naive5m=${s.naive5m.toFixed(3)} reference=${s.reference.toFixed(3)}`);
  info("live SOL/USDC sigma sanity", `robust/reference=${s.robustVsReferencePct?.toFixed(1)}% flagged(>25%)=${s.flagged}; naive/robust=${(s.naive5m / s.robust).toFixed(2)}x; returns=${s.returns} (${s.returnsPerOffset}/offset), window ${s.window.from} → ${s.window.to}`);
  info("live SOL/USDC LVR scaling", `naive-vs-robust LVR inflation = ${((s.naive5m / s.robust) ** 2).toFixed(2)}x (LVR ∝ sigma²)`);

  const c1h = await getPoolOhlcv(addr, { timeframe: "hour", aggregate: 1, lookbackDays: 90 });
  const P = pSqrt;
  const horizonDays = 7;
  const sim = simulateDowntime(P, P * 0.9, P * 1.1, s.robust, horizonDays, 600, 11);
  const rep = replayDowntime(c1h, 0.9, 1.1, horizonDays * 86400, { toSec: Math.floor(Date.now() / 1000) });
  check("live SOL/USDC: simulated and replayed downtime are finite numbers (or an explicit insufficient-history state)", Number.isFinite(sim.outOfRangeFraction) && (rep.sufficient ? Number.isFinite(rep.outOfRangeFraction) : !!rep.reason));
  info("live SOL/USDC downtime ±10%, 7d", `simulated(σ=${s.robust.toFixed(2)})=${(sim.outOfRangeFraction * 100).toFixed(1)}%  replayed=${rep.sufficient ? (rep.outOfRangeFraction * 100).toFixed(1) + "% (bounds " + (rep.lowerBound * 100).toFixed(1) + "–" + (rep.upperBound * 100).toFixed(1) + "%, breach in " + (rep.breachRate * 100).toFixed(0) + "% of windows)" : "insufficient history: " + rep.reason}  windows=${rep.windows} non-overlapping=${rep.nonOverlapping} lookback=${rep.lookbackDays.toFixed(1)}d`);

  const ref1 = await referenceSeries({ baseCoinId: "wrapped-solana", quoteCoinId: "usd-coin" }, 1);
  const last24 = c5.filter((c) => c.t * 1000 >= Date.now() - 24 * 3600_000);
  const d = summarizeDivergence(divergenceSeries(last24, ref1, 10 * 60_000, 300));
  check("live SOL/USDC: 24h divergence has samples and is finite", d.n >= 24 && Number.isFinite(d.meanAbsBps), `n=${d.n} mean|bps|=${d.meanAbsBps.toFixed(1)} p95=${d.p95AbsBps.toFixed(1)}`);

  // Effective liquidity (tick arrays, one getMultipleAccounts per pool): self-check, stability between two reads.
  for (const name of ["SOL / USDC", "NVDAx / USDC", "TSLAx / USDC"]) {
    const cfg = POOLS.find((x) => x.name === name)!;
    const c5p = await getPoolOhlcv(cfg.address, { timeframe: "minute", aggregate: 5, lookbackDays: 7 });
    const decA = cfg.flipped ? cfg.quote.decimals : cfg.base.decimals;
    const decB = cfg.flipped ? cfg.base.decimals : cfg.quote.decimals;
    const prm = { address: cfg.address, tickSpacing: cfg.tickSpacing!, decA, decB, flipped: cfg.flipped, c5: c5p };
    const before = rpcStats().getMultipleAccounts ?? 0;
    const a = await loadLiquidity(prm);
    const calls = (rpcStats().getMultipleAccounts ?? 0) - before;
    check(`live ${name}: tick-array self-check passes and L_eff is finite`, a.status === "ok" && Number.isFinite(a.Leff) && a.Leff > 0, a.status === "ok" ? `L_now=${a.Lnow.toExponential(4)} L_eff=${a.Leff.toExponential(4)} ratio=${a.ratio.toFixed(3)} flagged=${a.flagged} arrays ${a.profile.arraysExisting}/${a.profile.arraysRequested} ticks=${a.profile.initializedTicks} slot=${a.slot}` : (a.reason ?? ""));
    check(`live ${name}: exactly one getMultipleAccounts call`, calls === 1, `calls=${calls}`);
    await new Promise((r) => setTimeout(r, 6000));
    const b2 = await loadLiquidity(prm);
    if (a.status === "ok" && b2.status === "ok") {
      const dNow = Math.abs(b2.Lnow / a.Lnow - 1);
      const dEff = Math.abs(b2.Leff / a.Leff - 1);
      check(`live ${name}: L_eff moves less than 5% between two reads 6s apart`, dEff < 0.05, `L_now ${(dNow * 100).toFixed(2)}% -> L_eff ${(dEff * 100).toFixed(2)}%`);
    }
  }
} else console.log("SKIP  live checks (no env)");

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall model checks passed");
process.exit(failed ? 1 : 0);
