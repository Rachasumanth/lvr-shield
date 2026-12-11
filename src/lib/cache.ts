// In-memory TTL cache with in-flight de-duplication. Per serverless instance; keeps
// public traffic far below the CoinGecko 500 RPM limit.
type Entry<T> = { at: number; value: T };
// State lives on globalThis: Next.js may bundle each route handler separately, and the board, the pool page and the comparison route must share ONE
// cache (and one in-flight map) so they can never serve numbers built from different reads.
const g = globalThis as unknown as { __lvrCache?: { store: Map<string, Entry<unknown>>; inflight: Map<string, Promise<unknown>> } };
const shared = (g.__lvrCache ??= { store: new Map(), inflight: new Map() });
const store = shared.store;
const inflight = shared.inflight;

export async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = store.get(key) as Entry<T> | undefined;
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const pending = inflight.get(key) as Promise<T> | undefined;
  if (pending) return pending;
  const p = load()
    .then((value) => {
      store.set(key, { at: Date.now(), value });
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
      store.set(key, { at: Date.now(), value, version } as Entry<unknown>);
      return value;
    })
    .finally(() => inflight.delete(ik));
  inflight.set(ik, p);
  return p;
}

export function clearCache() {
  store.clear();
  inflight.clear();
}
