// Simple in-memory rate limiter for the RPC-backed routes (stage, simulate, balances).
// Works behind a reverse proxy (Caddy -> :3000): the client IP is the first hop of x-forwarded-for.
// State lives on globalThis so every route bundle in the same Node process shares one counter.
import { NextResponse } from "next/server";

export const LIMIT_PER_MINUTE = 20; // per IP, summed across stage + simulate + balances
export const GLOBAL_LIMIT_PER_MINUTE = 240; // all clients together: a ceiling for the Helius quota if IPs are rotated or spoofed
const WINDOW_MS = 60_000;
const MAX_TRACKED_IPS = 5000;

type Store = { hits: Map<string, number[]>; all: number[] };
const g = globalThis as unknown as { __lvrRateLimit?: Store };
const store: Store = (g.__lvrRateLimit ??= { hits: new Map(), all: [] });

export function clientIp(headers: Headers): string {
  const xff = headers.get("x-forwarded-for");
  const first = xff?.split(",")[0]?.trim();
  return first || headers.get("x-real-ip")?.trim() || "unknown";
}

export type LimitResult = { ok: true } | { ok: false; retryAfterSeconds: number; scope: "ip" | "global" };

/** Pure core, exported for tests. `now` is injectable. */
export function checkLimit(ip: string, now = Date.now(), s: Store = store, perIp = LIMIT_PER_MINUTE, global = GLOBAL_LIMIT_PER_MINUTE): LimitResult {
  const cutoff = now - WINDOW_MS;
  while (s.all.length && s.all[0] <= cutoff) s.all.shift();
  const mine = (s.hits.get(ip) ?? []).filter((t) => t > cutoff);
  if (mine.length >= perIp) return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((mine[0] + WINDOW_MS - now) / 1000)), scope: "ip" };
  if (s.all.length >= global) return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((s.all[0] + WINDOW_MS - now) / 1000)), scope: "global" };
  mine.push(now);
  s.all.push(now);
  s.hits.set(ip, mine);
  if (s.hits.size > MAX_TRACKED_IPS) {
    for (const [k, v] of s.hits) if (!v.length || v[v.length - 1] <= cutoff) s.hits.delete(k);
    if (s.hits.size > MAX_TRACKED_IPS) s.hits.clear(); // pathological: drop everything rather than grow without bound
  }
  return { ok: true };
}

/** Returns a 429 response when the caller is over the limit, otherwise null. */
export function rateLimited(req: { headers: Headers }): NextResponse | null {
  const r = checkLimit(clientIp(req.headers));
  if (r.ok) return null;
  const msg = r.scope === "ip" ? `Rate limit exceeded: at most ${LIMIT_PER_MINUTE} requests per minute per client. Try again in ${r.retryAfterSeconds}s.` : `The service is busy (global rate limit). Try again in ${r.retryAfterSeconds}s.`;
  return NextResponse.json({ error: msg, retryAfterSeconds: r.retryAfterSeconds }, { status: 429, headers: { "retry-after": String(r.retryAfterSeconds), "cache-control": "no-store" } });
}

export function resetRateLimitForTests() {
  store.hits.clear();
  store.all.length = 0;
}
