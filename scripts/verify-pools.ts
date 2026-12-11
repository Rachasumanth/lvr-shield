// Day-1 verification: curate Orca Whirlpool pools, verify clean minutely OHLCV + global reference coverage.
// Pools that fail are EXCLUDED (never approximated). Output: data/pools.json + data/verification-report.json
import { writeFileSync } from "node:fs";
import { getPool, getPoolOhlcv, type Candle } from "../src/lib/coingecko";
import { fetchWhirlpool } from "../src/lib/orca";
import { referenceSeries } from "../src/lib/reference";
import { buildSelection } from "./selection";
import { divergenceSeries, summarizeDivergence, realizedSigma } from "../src/lib/lvr";

type Cand = { address: string; category: "spl" | "tokenized-stock"; rwaId?: string };
const CANDIDATES: Cand[] = [
  { address: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE", category: "spl" }, // SOL/USDC
  { address: "HktfL7iwGKT5QHjywQkcDnZXScoh811k7akrMZJkCcEF", category: "spl" }, // WETH/SOL
  { address: "B5EwJVDuAauzUEEdwvbuXzbFFgEYnUqqS37TUM1c4PQA", category: "spl" }, // WBTC/SOL
  { address: "5hWJUNTtEtKmKgDXpthJXXRRmJrz5vJ7uJzrUNVdrwLg", category: "spl" }, // USDC/JitoSOL
  { address: "C1MgLojNLWBKADvu9BHdtgzz1oZX4dZ5zGdGcgvvW8Wz", category: "spl" }, // JUP/SOL
  { address: "5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9", category: "spl" }, // Bonk/SOL
  { address: "D6NdKrKNQPmRZCCnG1GqXtF7MMoHB7qR6GU5TkG59Qz1", category: "spl" }, // WIF/SOL
  { address: "Ckp1kwZqosaLU1h3zWtuaMBubyWM7LX3cxYezRVin7p2", category: "spl" }, // TRUMP/SOL
  { address: "8erNF5u3CHrqZJXtkfY8CjSxFYF1yqHmN8uDbAhk6tWM", category: "spl" }, // PYTH/SOL
  { address: "6a3m2EgFFKfsFuQtP4LJJXPcAe3TQYXNyHUjjZpUxYgd", category: "spl" }, // JLP/SOL
  { address: "3ndjN1nJVUKGrJBc1hhVpER6kWTZKHdyDrPyCJyX3CXK", category: "spl" }, // KMNO/USDC
  { address: "BofA2ViUSudPBTUms2KRuG6AHNeMawjNfwqTJDgx5BKW", category: "spl" }, // PUMP/SOL
  { address: "AqJ5JYNb7ApkJwvbuXxPnTtKeuizjvC1s2fkp382y9LC", category: "spl" }, // mSOL/USDC
  { address: "HxA6SKW5qA4o12fjVgTpXdq2YnZ5Zv1s7SB4FFomsyLM", category: "spl" }, // cbBTC/USDC
  { address: "6R4r93V5fcMzc13CL2enEepDSYcr4Qx3ptZBDwudTXCo", category: "tokenized-stock", rwaId: "nvidia" }, // NVDAx/USDC
  { address: "8Vy5Rjb9vg5nLb8L1r4Di8p9py5BTkp8UJSMHG8AD2zs", category: "tokenized-stock", rwaId: "nvidia" }, // NVDAx/SOL
  { address: "Fae5dWVntUt6zbWu2voXxioDpMii7SqQwtsxBmoVCsHR", category: "tokenized-stock", rwaId: "spdr-s-p-500-etf-trust" }, // SPYx/USDC
  { address: "9p7abUFv31ycgu9kckvnoqMMvBy67dqTDM2m6HP9xokN", category: "tokenized-stock", rwaId: "tesla" }, // TSLAx/USDC
  { address: "GxgCVoHKS4yWz2DqYML2vgXDLVHCwGSy76MMjbKejnZk", category: "tokenized-stock", rwaId: "alphabet-class-a" }, // GOOGLx/USDC
  { address: "ASAxmEaTT1HFe3mVC3zbKDE4tuB28W7732XQrEMBM5W2", category: "tokenized-stock", rwaId: "spacex" }, // SPCXx/USDC
  { address: "5tGLudhm9pHtqbtfymvdarbD59AyMyYimXXwbFfzETV9", category: "tokenized-stock", rwaId: "spdr-gold-shares" }, // GLDx/USDC
  { address: "8Z9m9PzPSMJymPHY7Rsbye4QCJHzxTrban5kcgujc6bw", category: "tokenized-stock", rwaId: "invesco-qqq-etf" }, // QQQx/SOL
  { address: "Djdm88bGU5NLHvMEWCZqsbLGd28vL8KeS2mxejTnPzoW", category: "tokenized-stock", rwaId: "apple" }, // AAPLx/USDC
];

const DAYS = 7;
const BARS_5M = DAYS * 288;
// Thresholds for "clean": exclude rather than approximate.
const MIN_COVERAGE_5M = 0.5; // share of 5m buckets with at least one trade over 7d
const MAX_BAD_TICK_LOGRET = 0.25; // |ln(c_i/c_{i-1})| within <=15min above this = bad tick
const MIN_REF_POINTS = 200; // 5-min reference points over 24h (max 288)
const MAX_MEDIAN_ABS_DIV_BPS = 400; // sanity bound: larger means the reference mapping is wrong
const MIN_TVL = 5_000;
const MIN_VOL24 = 20_000;

function median(a: number[]) {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : NaN;
}

async function verify(c: Cand) {
  const reasons: string[] = [];
  const pool = await getPool(c.address);
  const a = pool.data.attributes;
  const tokens = pool.included?.filter((i) => i.type === "token") ?? [];
  const base = tokens.find((t) => t.id === pool.data.relationships.base_token.data.id)!.attributes;
  const quote = tokens.find((t) => t.id === pool.data.relationships.quote_token.data.id)!.attributes;
  const dex = pool.data.relationships.dex.data.id;
  if (dex !== "orca") reasons.push(`dex is ${dex}, not orca`);
  const tvl = Number(a.reserve_in_usd);
  const vol24 = Number(a.volume_usd.h24);
  if (tvl < MIN_TVL) reasons.push(`TVL $${Math.round(tvl)} < ${MIN_TVL}`);
  if (vol24 < MIN_VOL24) reasons.push(`24h volume $${Math.round(vol24)} < ${MIN_VOL24}`);

  // onchain
  let wp;
  try {
    wp = await fetchWhirlpool(c.address);
    const mints = new Set([wp.tokenMintA, wp.tokenMintB]);
    if (!mints.has(base.address) || !mints.has(quote.address)) reasons.push("onchain mints do not match CoinGecko tokens");
    if (wp.decimalsA !== (wp.tokenMintA === base.address ? base.decimals : quote.decimals)) reasons.push("decimals mismatch vs CoinGecko");
  } catch (e) {
    reasons.push(`onchain read failed: ${(e as Error).message}`);
  }

  // OHLCV 5m (7d) + 1m (last 6h)
  let c5: Candle[] = [];
  let c1: Candle[] = [];
  try {
    c5 = await getPoolOhlcv(c.address, { timeframe: "minute", aggregate: 5, lookbackDays: BARS_5M / 288 });
    c1 = await getPoolOhlcv(c.address, { timeframe: "minute", aggregate: 1, lookbackDays: 0.25 });
  } catch (e) {
    reasons.push(`ohlcv failed: ${(e as Error).message}`);
  }
  const span5 = c5.length ? (c5[c5.length - 1].t - c5[0].t) / 300 + 1 : 0;
  const coverage5 = c5.length / BARS_5M;
  if (c5.length === 0) reasons.push("no 5m OHLCV");
  else {
    if (span5 < BARS_5M * 0.9) reasons.push(`5m history spans only ${(span5 / 288).toFixed(1)}d of ${DAYS}d`);
    if (coverage5 < MIN_COVERAGE_5M) reasons.push(`5m coverage ${(coverage5 * 100).toFixed(0)}% < ${MIN_COVERAGE_5M * 100}%`);
  }
  let badTicks = 0;
  for (let i = 1; i < c5.length; i++) {
    if (c5[i].t - c5[i - 1].t <= 900 && Math.abs(Math.log(c5[i].c / c5[i - 1].c)) > MAX_BAD_TICK_LOGRET) badTicks++;
    if (c5[i].h < c5[i].l || c5[i].c <= 0) badTicks++;
  }
  if (badTicks > 0) reasons.push(`${badTicks} bad ticks in 5m OHLCV`);
  if (c1.length < 30) reasons.push(`1m OHLCV too sparse (${c1.length} bars in 6h)`);

  // reference
  const spec = { baseCoinId: base.coingecko_coin_id, quoteCoinId: quote.coingecko_coin_id, rwaId: c.rwaId };
  if (!c.rwaId && !spec.baseCoinId) reasons.push("base token has no CoinGecko coin id");
  if (!spec.quoteCoinId) reasons.push("quote token has no CoinGecko coin id");
  let refPts = 0;
  let divSummary: ReturnType<typeof summarizeDivergence> | undefined;
  try {
    const ref = await referenceSeries(spec, 1);
    refPts = ref.length;
    if (refPts < MIN_REF_POINTS) reasons.push(`reference series has ${refPts} points (<${MIN_REF_POINTS})`);
    const last24 = c5.filter((x) => x.t * 1000 >= Date.now() - 24 * 3600_000);
    const div = divergenceSeries(last24, ref, 10 * 60_000);
    divSummary = summarizeDivergence(div);
    if (div.length < 50) reasons.push(`only ${div.length} aligned pool/reference samples in 24h`);
    const med = median(div.map((d) => Math.abs(d.bps)));
    if (!(med <= MAX_MEDIAN_ABS_DIV_BPS)) reasons.push(`median |divergence| ${med?.toFixed?.(0)} bps > ${MAX_MEDIAN_ABS_DIV_BPS} (reference mapping suspect)`);
  } catch (e) {
    reasons.push(`reference failed: ${(e as Error).message}`);
  }

  const flipped = wp ? wp.tokenMintA !== base.address : false;
  const sigma5 = realizedSigma(c5);
  return {
    ok: reasons.length === 0,
    reasons,
    pool: {
      address: c.address,
      name: a.name,
      category: c.category,
      rwaId: c.rwaId ?? null,
      base: { mint: base.address, symbol: base.symbol, decimals: base.decimals, cgCoinId: base.coingecko_coin_id },
      quote: { mint: quote.address, symbol: quote.symbol, decimals: quote.decimals, cgCoinId: quote.coingecko_coin_id },
      flipped, // true when Orca token A is the CoinGecko QUOTE token
      tickSpacing: wp?.tickSpacing ?? null,
      feeRate: wp?.feeRate ?? null,
    },
    stats: { tvlUsd: tvl, vol24Usd: vol24, candles5m: c5.length, coverage5m: +coverage5.toFixed(3), candles1m6h: c1.length, refPoints24h: refPts, sigma7d: +sigma5.sigma.toFixed(3), divergence24h: divSummary },
  };
}

// Curated launch set (15 pools), HAND-PICKED from the verified candidates: a balanced mix of SPL pairs and tokenized stocks, and a cap on the number of pools because each
// served pool costs a fixed set of CoinGecko calls per refresh. It is not a ranking by TVL or volume. The remaining verified candidates stay in the report as
// "verified, not selected"; the `selection` block written below states this, with the excluded pools.
const SELECTED = new Set([
  "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE", "HktfL7iwGKT5QHjywQkcDnZXScoh811k7akrMZJkCcEF", "B5EwJVDuAauzUEEdwvbuXzbFFgEYnUqqS37TUM1c4PQA",
  "C1MgLojNLWBKADvu9BHdtgzz1oZX4dZ5zGdGcgvvW8Wz", "6a3m2EgFFKfsFuQtP4LJJXPcAe3TQYXNyHUjjZpUxYgd", "5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9",
  "D6NdKrKNQPmRZCCnG1GqXtF7MMoHB7qR6GU5TkG59Qz1", "8erNF5u3CHrqZJXtkfY8CjSxFYF1yqHmN8uDbAhk6tWM",
  "6R4r93V5fcMzc13CL2enEepDSYcr4Qx3ptZBDwudTXCo", "Fae5dWVntUt6zbWu2voXxioDpMii7SqQwtsxBmoVCsHR", "9p7abUFv31ycgu9kckvnoqMMvBy67dqTDM2m6HP9xokN",
  "GxgCVoHKS4yWz2DqYML2vgXDLVHCwGSy76MMjbKejnZk", "ASAxmEaTT1HFe3mVC3zbKDE4tuB28W7732XQrEMBM5W2", "5tGLudhm9pHtqbtfymvdarbD59AyMyYimXXwbFfzETV9",
  "Djdm88bGU5NLHvMEWCZqsbLGd28vL8KeS2mxejTnPzoW",
]);

const results: any[] = [];
for (const c of CANDIDATES) {
  try {
    const r = await verify(c);
    results.push(r);
    console.log(r.ok ? "PASS" : "FAIL", r.pool.name.padEnd(18), c.address.slice(0, 6), JSON.stringify(r.stats), r.reasons.join("; "));
  } catch (e) {
    console.log("ERROR", c.address, (e as Error).message);
    results.push({ ok: false, reasons: [`unexpected: ${(e as Error).message}`], pool: { address: c.address }, stats: {} });
  }
}
const passed = results.filter((r) => r.ok);
for (const r of results) r.selected = r.ok && SELECTED.has(r.pool.address);
const generatedAt = new Date().toISOString();
const thresholds = { MIN_COVERAGE_5M, MAX_BAD_TICK_LOGRET, MIN_REF_POINTS, MAX_MEDIAN_ABS_DIV_BPS, MIN_TVL, MIN_VOL24 };
const selection = buildSelection(results, generatedAt, { MIN_TVL, MIN_VOL24 });
writeFileSync("data/verification-report.json", JSON.stringify({ generatedAt, thresholds, selection, results }, null, 2));
writeFileSync("data/pools.json", JSON.stringify({ generatedAt, selection, pools: passed.filter((r) => SELECTED.has(r.pool.address)).map((r) => ({ ...r.pool, stats: r.stats })) }, null, 2));
const sel = passed.filter((r) => SELECTED.has(r.pool.address));
console.log(`\n${passed.length} of ${CANDIDATES.length} candidates verified; ${sel.length} selected. spl=${sel.filter((r) => r.pool.category === "spl").length} stocks=${sel.filter((r) => r.pool.category === "tokenized-stock").length}`);
