// Measures the CoinGecko credit cost of building the board: a cold build, then a second build after the 5-minute caches have expired (what every
// pre-warm cycle costs). Reads GET {base}/key before and after (current_total_monthly_calls) and also counts every request this process sends to
// CoinGecko by path. The key's counter is shared with anything else using the key, so the process-side count is the cleaner number.
// Run: LVR_STATE_DIR=/tmp/lvr-measure npx tsx --env-file=.env.local scripts/measure-credits.ts [secondPassDelaySec=310]
import { buildBoardBody } from "../src/lib/boardData";
import { clearCache } from "../src/lib/cache";
import { config } from "../src/lib/config";

const counts: Record<string, number> = {};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith(config.coingeckoBase)) {
    const p = url.slice(config.coingeckoBase.length).split("?")[0].replace(/0x[0-9a-f]+|[1-9A-HJ-NP-Za-km-z]{32,44}/g, ":addr").replace(/\/(coins|rwas)\/[^/]+/, "/$1/:id");
    counts[p] = (counts[p] ?? 0) + 1;
  }
  return realFetch(input, init);
}) as typeof fetch;

async function used(): Promise<number> {
  const r = await realFetch(`${config.coingeckoBase}/key`, { headers: { "x-cg-pro-api-key": config.coingeckoKey } });
  return ((await r.json()) as { current_total_monthly_calls: number }).current_total_monthly_calls;
}
const total = () => Object.values(counts).reduce((a, b) => a + b, 0);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function pass(label: string) {
  for (const k of Object.keys(counts)) delete counts[k];
  const before = await used();
  const t0 = Date.now();
  const body = await buildBoardBody();
  const ms = Date.now() - t0;
  await sleep(8000); // the key counter lags a few seconds
  const after = await used();
  console.log(JSON.stringify({ pass: label, pools: body.pools.length, errors: body.errors.length, buildMs: ms, keyBefore: before, keyAfter: after, keyDelta: after - before, processCgRequests: total(), byPath: { ...counts }, rpcCalls: body.rpcCalls }, null, 1));
}

async function main() {
  const delay = Number(process.argv[2] ?? 310);
  clearCache();
  await pass("cold");
  console.log(`waiting ${delay}s for the 5-minute caches to expire ...`);
  await sleep(delay * 1000);
  await pass("warm-cycle (all <=5 min caches expired, static ones kept)");
}
main().then(() => process.exit(0));
