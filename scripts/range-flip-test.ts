// "Range flip" claim test (run FIRST, before building UI):
//  1. In range, discrete numerical LVR matches sigma^2 * L * sqrt(P) / 4.
//  2. Crossing a bound flips the position to 100% one asset and LVR + fees drop to exactly 0.
//  3. Live check: onchain Whirlpool state decodes to a price/tick consistent with CoinGecko.
import { composition, yieldModel, simulateDowntime } from "../src/lib/lvr";
import { simulateLvrVsFormula } from "../src/lib/lvrSim";
import { fetchWhirlpool, priceFromSqrtX64, priceFromTick, liquidityReal } from "../src/lib/orca";
import { getPool } from "../src/lib/coingecko";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`);
  if (!ok) failed++;
};

// 1. formula vs definition (range wide enough that most time is in range, narrow enough to exit sometimes)
const wide = simulateLvrVsFormula({ P0: 100, Pa: 50, Pb: 200, L: 1000, sigma: 0.8, years: 1 / 52, steps: 2016, paths: 300 });
check("in-range LVR: numeric within 5% of sigma^2*L*sqrt(P)/4", Math.abs(wide.ratio - 1) < 0.05, `ratio=${wide.ratio.toFixed(4)} out-of-range=${(wide.outOfRangeFraction * 100).toFixed(1)}%`);
const tight = simulateLvrVsFormula({ P0: 100, Pa: 95, Pb: 105, L: 1000, sigma: 0.8, years: 1 / 52, steps: 2016, paths: 300, seed: 9 });
check("tight range (frequent exits): numeric within 8% of formula-in-range-only", Math.abs(tight.ratio - 1) < 0.08, `ratio=${tight.ratio.toFixed(4)} out-of-range=${(tight.outOfRangeFraction * 100).toFixed(1)}% flips/path=${tight.flips.toFixed(1)}`);

// 2. flip behaviour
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

// 3. live read-only mainnet checks (no transactions are sent)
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
} else console.log("SKIP  live checks (no env)");

console.log(failed ? `\n${failed} check(s) FAILED` : "\nrange-flip claim holds: all checks passed");
process.exit(failed ? 1 : 0);
