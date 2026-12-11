// In-memory TTL cache with in-flight de-duplication. Per serverless instance; keeps
// public traffic far below the CoinGecko 500 RPM limit.
type Entry<T> = { at: number; value: T; ttl?: number };
// State lives on globalThis: Next.js may bundle each route handler separately, and the board, the pool page and the comparison route must share ONE
// cache (and one in-flight map) so they can never serve numbers built from different reads.
type Shared = { store: Map<string, Entry<unknown>>; inflight: Map<string, Promise<unknown>>; aux?: Map<string, unknown> };
const g = globalThis as unknown as { __lvrCache?: Shared };
const shared: Shared = (g.__lvrCache ??= { store: new Map(), inflight: new Map() });
const store = shared.store;
const inflight = shared.inflight;
/** Long-lived derived state that must be dropped by clearCache() together with the TTL entries (e.g. the incremental 5m candle history). */
export const cacheAux = <T>(name: string, init: () => T): T => {
  const aux = (shared.aux ??= new Map());
  if (!aux.has(name)) aux.set(name, init());
  return aux.get(name) as T;
};

// Entries are keyed by time buckets (e.g. one OHLCV key per 5 minutes), so without eviction a long-running server (the background pre-warm keeps one
// running for days) would hold every bucket ever fetched. Expired entries (older than 3x their TTL, at least 15 minutes) are dropped on a slow sweep.
let sets = 0;
function sweep() {
  const now = Date.now();
  for (const [k, e] of store) if (e.ttl !== undefined && now - e.at > Math.max(15 * 60_000, 3 * e.ttl)) store.delete(k);
}
const put = <T>(key: string, value: T, ttl: number, extra?: object) => {
  store.set(key, { at: Date.now(), value, ttl, ...extra } as Entry<unknown>);
  if (++sets % 200 === 0) sweep();
};

export async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = store.get(key) as Entry<T> | undefined;
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const pending = inflight.get(key) as Promise<T> | undefined;
  if (pending) return pending;
  const p = load()
    .then((value) => {
      put(key, value, ttlMs);
      return value;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/**
 * Like `cached`, but a hit also requires the stored `version` to match. Used for derived snapshots: they are valid only while the shared core
 * they were built from is the current one, so two consumers of the same pool can never serve numbers built from different cores.
 */
export async function cachedVersioned<T>(key: string, ttlMs: number, version: string, load: () => Promise<T>): Promise<T> {
  const hit = store.get(key) as (Entry<T> & { version?: string }) | undefined;
  if (hit && hit.version === version && Date.now() - hit.at < ttlMs) return hit.value;
  const ik = `${key}@${version}`;
  const pending = inflight.get(ik) as Promise<T> | undefined;
  if (pending) return pending;
  const p = load()
    .then((value) => {
      put(key, value, ttlMs, { version });
      return value;
    })
    .finally(() => inflight.delete(ik));
  inflight.set(ik, p);
  return p;
}

export function clearCache() {
  store.clear();
  inflight.clear();
  shared.aux?.clear();
}
export const cacheSize = () => store.size;
