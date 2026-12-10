import { config, TTL } from "./config";
import { cached } from "./cache";
import { POOLS } from "./pools";

const KNOWN_COIN_IDS = [...new Set(POOLS.flatMap((p) => [p.base.cgCoinId, p.quote.cgCoinId]).filter((x): x is string => !!x))];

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

export type OhlcvOpts = { timeframe: "minute" | "hour"; aggregate: number; lookbackDays: number };

/**
 * Pool OHLCV in quote-token terms (currency=token). Pages backwards with before_timestamp (max 1000 candles per call)
 * until the lookback is covered. In this mode `v` is volume in QUOTE-token units (verified: sum of 24 hourly `v` for
 * WETH/SOL x SOL/USD ~ volume_usd.h24). Missing intervals (no trades) are NOT filled: callers must use real elapsed time.
 * `ttlMs` also defines the cache bucket so repeated calls within a TTL share one fetch.
 */
export async function getPoolOhlcv(address: string, opts: OhlcvOpts, ttlMs?: number): Promise<Candle[]> {
  const barSec = opts.aggregate * (opts.timeframe === "hour" ? 3600 : 60);
  const ttl = ttlMs ?? (opts.timeframe === "hour" ? TTL.ohlcv1h : opts.aggregate <= 1 ? TTL.ohlcv1m : TTL.ohlcv5m);
  const bucketSec = Math.max(barSec, ttl / 1000);
  const endBucket = Math.floor(Date.now() / 1000 / bucketSec) * bucketSec; // stable key within the TTL
  const sinceSec = endBucket - opts.lookbackDays * 86400;
  const key = `/onchain/networks/solana/pools/${address}/ohlcv/${opts.timeframe}?aggregate=${opts.aggregate}&days=${opts.lookbackDays}&end=${endBucket}`;
  return cached<Candle[]>("cg:" + key, ttl, async () => {
    const out = new Map<number, Candle>();
    let before = Math.floor(Date.now() / 1000) + 1;
    for (let page = 0; page < 12; page++) {
      const path = `/onchain/networks/solana/pools/${address}/ohlcv/${opts.timeframe}?aggregate=${opts.aggregate}&before_timestamp=${before}&limit=1000&currency=token&include_empty_intervals=false`;
      const r = await cgFetch<OhlcvResponse>(path);
      const list = r.data.attributes.ohlcv_list;
      if (!list.length) break;
      let oldest = before;
      for (const [t, o, h, l, c, v] of list) {
        out.set(t, { t, o, h, l, c, v });
        oldest = Math.min(oldest, t);
      }
      if (oldest >= before || oldest <= sinceSec || list.length < 1000) break;
      before = oldest;
    }
    return [...out.values()].filter((c) => c.t >= sinceSec).sort((a, b) => a.t - b.t);
  });
}

/** Pool details for many pools in one call (max 30 per CoinGecko call). Keyed by address. */
export async function getPoolsMulti(addresses: string[]): Promise<Record<string, CgPoolResponse>> {
  const out: Record<string, CgPoolResponse> = {};
  for (let i = 0; i < addresses.length; i += 30) {
    const chunk = addresses.slice(i, i + 30);
    const r = await cg<CgMultiResponse>(`/onchain/networks/solana/pools/multi/${chunk.join(",")}?include=base_token,quote_token`, TTL.live);
    for (const d of r.data) out[d.attributes.address] = { data: d, included: r.included };
  }
  return out;
}
type CgMultiResponse = { data: CgPoolResponse["data"][]; included?: CgPoolResponse["included"] };

// ---------- Token -> pools (sibling discovery) ----------
export type CgTokenPool = { id: string; attributes: CgPoolAttrs; relationships: CgPoolResponse["data"]["relationships"] };
export function getTokenPools(tokenMint: string, page: number) {
  return cg<{ data: CgTokenPool[] }>(`/onchain/networks/solana/tokens/${tokenMint}/pools?page=${page}`, TTL.compare);
}

// ---------- Global reference prices ----------
export type RwaTickers = { name: string; tickers: { base: string; target: string; market: { name: string; identifier: string }; last: number; converted_last: { usd: number }; converted_volume: { usd: number }; bid_ask_spread_percentage: number | null; is_stale: boolean; is_anomaly: boolean; timestamp: string; coin_id?: string }[] };
export type RwaChart = { tokenized_prices: [number, number][]; tokenized_market_caps?: [number, number][]; tokenized_total_volumes?: [number, number][] };
export type CoinChart = { prices: [number, number][] };

export const getRwa = (id: string) => cg<Record<string, unknown>>(`/rwas/${id}`, TTL.static);
export const getRwaTickers = (id: string) => cg<RwaTickers>(`/rwas/${id}/tickers`, TTL.reference);
export const getRwaChart = (id: string, days: number) => cg<RwaChart>(`/rwas/${id}/market_chart?days=${days}`, TTL.reference);
export const getCoinChart = (id: string, days: number) => cg<CoinChart>(`/coins/${id}/market_chart?vs_currency=usd&days=${days}`, TTL.reference);
/** One shared /simple/price call for every coin the app knows (cached once per TTL instead of once per pool). */
export async function getSimpleUsd(ids: string[]): Promise<Record<string, number>> {
  const all = [...new Set([...KNOWN_COIN_IDS, ...ids])].sort();
  const r = await cg<Record<string, { usd: number }>>(`/simple/price?ids=${all.join(",")}&vs_currencies=usd`, TTL.live);
  return Object.fromEntries(ids.map((id) => [id, r[id]?.usd]).filter(([, v]) => typeof v === "number"));
}
