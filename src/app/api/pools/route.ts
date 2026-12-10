import { buildSnapshot } from "@/lib/board";
import { cached } from "@/lib/cache";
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
    const body = await cached("board", TTL.live, async () => {
      // one CoinGecko call for every pool's details instead of one call per pool
      const pools = await getPoolsMulti(POOLS.map((p) => p.address));
      const results = await mapLimit(POOLS, 4, async (cfg) => {
        try {
          if (!pools[cfg.address]) throw new Error("pool missing from CoinGecko multi-pool response");
          const s = await buildSnapshot(cfg, { full: false }, { pool: pools[cfg.address] });
          return { ok: true as const, snapshot: s };
        } catch (e) {
          return { ok: false as const, address: cfg.address, name: cfg.name, error: (e as Error).message.replace(/api-key=[^&\s"']+/gi, "api-key=***") };
        }
      });
      return {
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
