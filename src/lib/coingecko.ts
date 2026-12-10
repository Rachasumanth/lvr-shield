import { config, TTL } from "./config";
import { cached } from "./cache";

export class CoinGeckoError extends Error {
  constructor(public status: number, public path: string, body: string) {
    super(`CoinGecko ${status} for ${path}: ${body.slice(0, 200)}`);
  }
}

// Simple in-process rate limiter: at most ~8 requests/second per instance (well under 500 RPM bursts).
let lastSlot = 0;
async function throttle() {
  const gap = 125;
  const now = Date.now();
  const slot = Math.max(now, lastSlot + gap);
  lastSlot = slot;
  if (slot > now) await new Promise((r) => setTimeout(r, slot - now));
}

async function cgFetch<T>(path: string, retries = 2): Promise<T> {
  await throttle();
  const res = await fetch(config.coingeckoBase + path, {
    headers: { "x-cg-pro-api-key": config.coingeckoKey, accept: "application/json" },
    cache: "no-store",
  });
  if (res.status === 429 && retries > 0) {
    await new Promise((r) => setTimeout(r, 1500));
    return cgFetch<T>(path, retries - 1);
  }
  const text = await res.text();
  if (!res.ok) throw new CoinGeckoError(res.status, path, text);
  return JSON.parse(text) as T;
}

export const cg = <T>(path: string, ttl: number) => cached<T>("cg:" + path, ttl, () => cgFetch<T>(path));

// ---------- Types (only the fields the app reads) ----------
export type CgPoolAttrs = {
  address: string;
  name: string;
  base_token_price_usd: string;
  quote_token_price_usd: string;
  base_token_price_quote_token: string;
  reserve_in_usd: string;
  volume_usd: Record<string, string>;
  price_change_percentage: Record<string, string>;
  pool_created_at: string;
};
export type CgToken = { address: string; symbol: string; name: string; decimals: number; coingecko_coin_id: string | null };
export type CgPoolResponse = {
  data: { id: string; attributes: CgPoolAttrs; relationships: { base_token: { data: { id: string } }; quote_token: { data: { id: string } }; dex: { data: { id: string } } } };
  included?: { id: string; type: string; attributes: CgToken }[];
};

export type Candle = { t: number; o: number; h: number; l: number; c: number; v: number }; // t = unix seconds (candle open)

export function getPool(address: string) {
  return cg<CgPoolResponse>(`/onchain/networks/solana/pools/${address}?include=base_token,quote_token`, TTL.live);
}

type OhlcvResponse = { data: { attributes: { ohlcv_list: number[][] } } };

/**
 * Pool OHLCV in quote-token terms (currency=token). Pages backwards with before_timestamp.
 * Missing intervals (no trades) are NOT filled: callers must use real elapsed time.
 */
export async function getPoolOhlcv(
  address: string,
  opts: { timeframe: "minute" | "second"; aggregate: number; bars: number; endSec?: number },
): Promise<Candle[]> {
  const ttl = opts.aggregate <= 1 ? TTL.ohlcv1m : TTL.ohlcv5m;
  const endBucket = opts.endSec ? opts.endSec : Math.floor(Date.now() / (ttl)) * (ttl / 1000); // stable key within TTL
  const key = `/onchain/networks/solana/pools/${address}/ohlcv/${opts.timeframe}?aggregate=${opts.aggregate}&bars=${opts.bars}&end=${endBucket}`;
  return cached<Candle[]>("cg:" + key, ttl, async () => {
    const out = new Map<number, Candle>();
    let before = opts.endSec ?? Math.floor(Date.now() / 1000) + 1;
    while (out.size < opts.bars) {
      const need = Math.min(1000, opts.bars - out.size);
      const path = `/onchain/networks/solana/pools/${address}/ohlcv/${opts.timeframe}?aggregate=${opts.aggregate}&before_timestamp=${before}&limit=${need}&currency=token&include_empty_intervals=false`;
      const r = await cgFetch<OhlcvResponse>(path);
      const list = r.data.attributes.ohlcv_list;
      if (!list.length) break;
      let oldest = before;
      for (const [t, o, h, l, c, v] of list) {
        out.set(t, { t, o, h, l, c, v });
        oldest = Math.min(oldest, t);
      }
      if (oldest >= before) break;
      before = oldest;
      if (list.length < need) break;
    }
    return [...out.values()].sort((a, b) => a.t - b.t);
  });
}

// ---------- Global reference prices ----------
export type RwaTickers = { name: string; tickers: { base: string; target: string; market: { name: string; identifier: string }; last: number; converted_last: { usd: number }; converted_volume: { usd: number }; bid_ask_spread_percentage: number | null; is_stale: boolean; is_anomaly: boolean; timestamp: string; coin_id?: string }[] };
export type RwaChart = { tokenized_prices: [number, number][]; tokenized_market_caps?: [number, number][]; tokenized_total_volumes?: [number, number][] };
export type CoinChart = { prices: [number, number][] };

export const getRwa = (id: string) => cg<Record<string, unknown>>(`/rwas/${id}`, TTL.static);
export const getRwaTickers = (id: string) => cg<RwaTickers>(`/rwas/${id}/tickers`, TTL.reference);
export const getRwaChart = (id: string, days: number) => cg<RwaChart>(`/rwas/${id}/market_chart?days=${days}`, TTL.reference);
export const getCoinChart = (id: string, days: number) => cg<CoinChart>(`/coins/${id}/market_chart?vs_currency=usd&days=${days}`, TTL.reference);
export async function getSimpleUsd(ids: string[]): Promise<Record<string, number>> {
  const r = await cg<Record<string, { usd: number }>>(`/simple/price?ids=${ids.join(",")}&vs_currencies=usd`, TTL.live);
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.usd]));
}
