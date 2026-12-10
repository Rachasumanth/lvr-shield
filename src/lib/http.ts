import { NextResponse } from "next/server";
import { findPool, type PoolCfg } from "./pools";
import { CoinGeckoError } from "./coingecko";

export const json = (body: unknown, init?: ResponseInit & { cacheSeconds?: number }) =>
  NextResponse.json(body, {
    ...init,
    headers: { ...(init?.headers ?? {}), "cache-control": init?.cacheSeconds ? `public, s-maxage=${init.cacheSeconds}, stale-while-revalidate=${init.cacheSeconds * 2}` : "no-store" },
  });

export function fail(e: unknown, status = 500) {
  const msg = e instanceof Error ? e.message : String(e);
  // Never leak keys: the RPC URL and CoinGecko key could appear in upstream error strings.
  const safe = msg.replace(/api-key=[^&\s"']+/gi, "api-key=***").replace(/CG-[A-Za-z0-9]+/g, "CG-***");
  return json({ error: safe }, { status: e instanceof CoinGeckoError && e.status === 429 ? 503 : status });
}

export class BadRequest extends Error {}

export function poolOr404(address: string): PoolCfg {
  const p = findPool(address);
  if (!p) throw new BadRequest(`Unknown pool: only the curated, verified pools are served`);
  return p;
}

export function num(v: unknown, name: string, opts: { min?: number; max?: number } = {}): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  if (typeof n !== "number" || !Number.isFinite(n)) throw new BadRequest(`${name} must be a finite number`);
  if (opts.min !== undefined && n < opts.min) throw new BadRequest(`${name} must be >= ${opts.min}`);
  if (opts.max !== undefined && n > opts.max) throw new BadRequest(`${name} must be <= ${opts.max}`);
  return n;
}

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export function pubkey(v: unknown, name: string): string {
  if (typeof v !== "string" || !B58.test(v)) throw new BadRequest(`${name} must be a base58 Solana address`);
  return v;
}

export function handle(e: unknown) {
  if (e instanceof BadRequest) return json({ error: e.message }, { status: 400 });
  return fail(e);
}
