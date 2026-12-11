// The board snapshot (what /api/pools serves) with stale-while-revalidate semantics.
//  * buildBoardBody() builds it: one CoinGecko multi-pool call, then each pool's shared core (CoinGecko candles + on-chain read) and snapshot.
//  * getBoard() serves the last good body immediately when one exists and refreshes in the background when it is older than the freshness window, so a
//    request never waits on a cold build while a stale body is available. `asOf` is the time the body was BUILT and is never touched on the way out;
//    `refresh` says how old it is, whether it is stale, and the last refresh error.
//  * Freshness window: the pre-warm interval while the background loop runs (see background.ts), TTL.core (60 s) otherwise.
import { buildSnapshot, getCore, type Snapshot } from "./board";
import { cachedVersioned } from "./cache";
import { getPoolsMulti } from "./coingecko";
import { TTL } from "./config";
import { gstate } from "./gstate";
import { rpcStats } from "./orca";
import { POOLS, POOLS_GENERATED_AT } from "./pools";
import { redact } from "./redact";
import { dqSummary, type DqSummary } from "./dataQuality";
import { sizedYieldOf, type SizedYield } from "./sizing";

export type BoardError = { ok: false; address: string; name: string; error: string | null };
export type BoardBody = {
  rpcCalls: Record<string, number>; // RPC requests made by the build of this body (empty when everything was cached)
  asOf: string; // when this body was built
  poolsVerifiedAt: string;
  pools: Snapshot[];
  errors: BoardError[];
};
export type BoardRefreshInfo = { builtAt: string; ageSec: number; stale: boolean; refreshing: boolean; freshWindowSec: number; backgroundPrewarm: boolean; lastError: string | null; consecutiveFailures: number };

type State = {
  body: BoardBody | null;
  builtAt: number | null;
  inflight: Promise<BoardBody> | null;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  lastBuildMs: number | null;
  refreshes: number;
};
const st = () => gstate<State>("board", () => ({ body: null, builtAt: null, inflight: null, lastAttemptAt: null, lastSuccessAt: null, lastError: null, consecutiveFailures: 0, lastBuildMs: null, refreshes: 0 }));

/** Background loop settings, written by background.ts. */
export type BgConfig = { active: boolean; intervalMs: number };
export const bgConfig = () => gstate<BgConfig>("bgConfig", () => ({ active: false, intervalMs: 15 * 60_000 }));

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

export async function buildBoardBody(): Promise<BoardBody> {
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
      return { cfg, core: null, error: redact((e as Error).message) };
    }
  });
  const version = cores.map((c) => c.core?.asOf ?? `err${errBucket}`).join("|");
  return cachedVersioned("board", TTL.core, version, async () => {
    const results = await mapLimit(cores, 4, async (c) => {
      if (!c.core) return { ok: false as const, address: c.cfg.address, name: c.cfg.name, error: c.error };
      try {
        const s = await cachedVersioned(`snap:${c.cfg.address}:board`, TTL.core, c.core.asOf, () => buildSnapshot(c.cfg, { full: false }, { pool: pools[c.cfg.address] }));
        return { ok: true as const, snapshot: s };
      } catch (e) {
        return { ok: false as const, address: c.cfg.address, name: c.cfg.name, error: redact((e as Error).message) };
      }
    });
    const rpcAfter = rpcStats();
    const rpc = Object.fromEntries(Object.keys(rpcAfter).map((k) => [k, rpcAfter[k] - (rpcBefore[k] ?? 0)]).filter(([, n]) => (n as number) > 0));
    return {
      rpcCalls: rpc,
      asOf: new Date().toISOString(),
      poolsVerifiedAt: POOLS_GENERATED_AT,
      pools: results.filter((r) => r.ok).map((r) => (r as { snapshot: Snapshot }).snapshot),
      errors: results.filter((r) => !r.ok) as BoardError[],
    };
  });
}

/** Rebuild the board (deduplicated). A build in which no pool could be read counts as a failure and never replaces a good body. */
export function refreshBoard(): Promise<BoardBody> {
  const s = st();
  if (s.inflight) return s.inflight;
  s.lastAttemptAt = Date.now();
  const t0 = Date.now();
  const p = (async () => {
    try {
      const body = await buildBoardBody();
      if (body.pools.length === 0) throw new Error(`no pool could be built (${body.errors[0]?.error ?? "unknown error"})`);
      s.body = body;
      s.builtAt = Date.parse(body.asOf);
      s.lastSuccessAt = Date.now();
      s.lastError = body.errors.length ? `${body.errors.length} pool(s) failed: ${body.errors.map((e) => e.name).join(", ")}` : null;
      s.consecutiveFailures = 0;
      s.refreshes++;
      s.lastBuildMs = Date.now() - t0;
      return body;
    } catch (e) {
      s.lastError = redact((e as Error).message);
      s.consecutiveFailures++;
      throw e;
    } finally {
      s.inflight = null;
    }
  })();
  s.inflight = p;
  p.catch(() => undefined); // the caller decides what to do with the rejection; never an unhandled one
  return p;
}

const freshMs = () => (bgConfig().active ? bgConfig().intervalMs : TTL.core);
const hardStaleMs = () => (bgConfig().active ? Math.max(3 * bgConfig().intervalMs, 45 * 60_000) : 10 * 60_000);

export function refreshInfo(now = Date.now()): BoardRefreshInfo | null {
  const s = st();
  if (!s.body || s.builtAt == null) return null;
  const age = now - s.builtAt;
  return { builtAt: new Date(s.builtAt).toISOString(), ageSec: Math.round(age / 1000), stale: age > freshMs(), refreshing: !!s.inflight, freshWindowSec: Math.round(freshMs() / 1000), backgroundPrewarm: bgConfig().active, lastError: s.lastError, consecutiveFailures: s.consecutiveFailures };
}

/** Serve the board. Cold start: build and wait. Otherwise: always the last good body, refreshed in the background once it is past the freshness window. */
export async function getBoard(): Promise<BoardBody & { refresh: BoardRefreshInfo }> {
  const s = st();
  if (!s.body) await refreshBoard();
  else {
    const age = Date.now() - (s.builtAt ?? 0);
    if (age > freshMs()) {
      if (age > hardStaleMs()) await refreshBoard().catch(() => undefined); // too old to serve without trying; on failure the stale body is still served, flagged
      else void refreshBoard().catch(() => undefined);
    }
  }
  const body = s.body!;
  return { ...body, refresh: refreshInfo()! };
}

/** A board pool with the yield for the requested deposit size. Derived from the cached snapshot by pure math: asking for another size never rebuilds a snapshot. */
export type SizedPool = Snapshot & { sized: SizedYield };
export function sizeBoard<T extends { pools: Snapshot[] }>(body: T, size: number): Omit<T, "pools"> & { size: number; pools: SizedPool[] } {
  return { ...body, size, pools: body.pools.map((p) => ({ ...p, sized: sizedYieldOf(p, size) })) };
}

export type BoardStatus = { hasBody: boolean; lastAttemptAt: number | null; lastSuccessAt: number | null; lastError: string | null; consecutiveFailures: number; lastBuildMs: number | null; refreshes: number; poolsOk: number | null; poolsFailed: number | null; dataQuality: DqSummary | null };
export function boardStatus(): BoardStatus {
  const s = st();
  return { hasBody: !!s.body, lastAttemptAt: s.lastAttemptAt, lastSuccessAt: s.lastSuccessAt, lastError: s.lastError, consecutiveFailures: s.consecutiveFailures, lastBuildMs: s.lastBuildMs, refreshes: s.refreshes, poolsOk: s.body?.pools.length ?? null, poolsFailed: s.body?.errors.length ?? null, dataQuality: s.body ? dqSummary(s.body.pools) : null };
}
