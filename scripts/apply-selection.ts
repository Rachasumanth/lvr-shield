// Adds the `selection` block to data/verification-report.json and data/pools.json (additive: every existing field is kept as it is) WITHOUT re-running the
// verification (which costs CoinGecko credits). Run: npx tsx scripts/apply-selection.ts
import { readFileSync, writeFileSync } from "node:fs";
import { buildSelection } from "./selection";

const reportPath = "data/verification-report.json";
const poolsPath = "data/pools.json";
const report = JSON.parse(readFileSync(reportPath, "utf8"));
const pools = JSON.parse(readFileSync(poolsPath, "utf8"));
const selection = buildSelection(report.results, report.generatedAt, report.thresholds);
const servedBefore = JSON.stringify(pools.pools);
writeFileSync(reportPath, JSON.stringify({ generatedAt: report.generatedAt, thresholds: report.thresholds, selection, results: report.results }, null, 2));
if (JSON.stringify(pools.pools) !== servedBefore) throw new Error("served pools changed");
writeFileSync(poolsPath, JSON.stringify({ generatedAt: pools.generatedAt, selection, pools: pools.pools }, null, 2));
console.log(`selection added: ${selection.selected} of ${selection.passedDataQuality} served, ${selection.excluded.length} excluded`);
