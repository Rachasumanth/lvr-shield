import { buildSnapshot, getCore } from "@/lib/board";
import { cachedVersioned } from "@/lib/cache";
import { rpcStats } from "@/lib/orca";
import { getPoolsMulti } from "@/lib/coingecko";
import { TTL } from "@/lib/config";
import { handle, json } from "@/lib/http";
import { POOLS, POOLS_GENERATED_AT } from "@/lib/pools";

export const maxDuration = 60;

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]);
      }
    }),
  );
  return out;
}

export async function GET() {
  try {
    const rpcBefore = rpcStats();
    // one CoinGecko call for every pool's details instead of one call per pool
    const pools = await getPoolsMulti(POOLS.map((p) => p.address));
    // Shared per-pool core (pool stats, 5m candles, on-chain state + tick arrays). The pool page reads the same core, and every derived snapshot is
    // valid only for the core it was built from, so the board and the pool page cannot show numbers from different reads.
    const errBucket = Math.floor(Date.now() / 15_000); // a failed pool is retried at most every 15 s
    const cores = await mapLimit(POOLS, 4, async (cfg) => {
      try {
        if (!pools[cfg.address]) throw new Error("pool missing from CoinGecko multi-pool response");
        return { cfg, core: await getCore(cfg, { pool: pools[cfg.address] }), error: null as string | null };
      } catch (e) {
        return { cfg, core: null, error: (e as Error).message.replace(/api-key=[^&\s"']+/gi, "api-key=***") };
      }
    });
    const version = cores.map((c) => c.core?.asOf ?? `err${errBucket}`).join("|");
    const body = await cachedVersioned("board", TTL.core, version, async () => {
      const results = await mapLimit(cores, 4, async (c) => {
        if (!c.core) return { ok: false as const, address: c.cfg.address, name: c.cfg.name, error: c.error };
        try {
          const s = await cachedVersioned(`snap:${c.cfg.address}:board`, TTL.core, c.core.asOf, () => buildSnapshot(c.cfg, { full: false }, { pool: pools[c.cfg.address] }));
          return { ok: true as const, snapshot: s };
        } catch (e) {
          return { ok: false as const, address: c.cfg.address, name: c.cfg.name, error: (e as Error).message.replace(/api-key=[^&\s"']+/gi, "api-key=***") };
        }
      });
      const rpcAfter = rpcStats();
      const rpc = Object.fromEntries(Object.keys(rpcAfter).map((k) => [k, rpcAfter[k] - (rpcBefore[k] ?? 0)]).filter(([, n]) => (n as number) > 0));
      return {
        rpcCalls: rpc, // RPC requests made by the request that built this board (empty when everything was cached)
        asOf: new Date().toISOString(),
        poolsVerifiedAt: POOLS_GENERATED_AT,
        pools: results.filter((r) => r.ok).map((r) => (r as { snapshot: unknown }).snapshot),
        errors: results.filter((r) => !r.ok),
      };
    });
    return json(body, { cacheSeconds: 30 });
  } catch (e) {
    return handle(e);
  }
}
