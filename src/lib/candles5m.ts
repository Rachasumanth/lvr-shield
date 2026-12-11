// 5-minute pool candles with INCREMENTAL refresh, to keep the CoinGecko credit cost of the background pre-warm small.
// A full 7-day history is 2,016 candles = up to 3 calls of 1,000 per pool. After the first full fetch, a refresh only asks for the candles since the
// newest one we hold (plus 4 candles of overlap, because the newest candle is still forming and gets revised): ONE call per pool per cycle.
// The history is rebuilt in full every 6 hours as a safety net. A pool whose incremental call fails keeps serving what it holds for up to 30 minutes.
import { cacheAux } from "./cache";
import { cg, getPoolOhlcv, type Candle } from "./coingecko";
import { TTL } from "./config";

export const FULL_REFETCH_MS = 6 * 3600_000;
export const MAX_STALE_MS = 30 * 60_000;
const CANDLE_SEC = 300;

type Entry = { candles: Candle[]; fullAt: number; fetchedAt: number };
const books = () => cacheAux("candles5m", () => ({ entries: new Map<string, Entry>(), inflight: new Map<string, Promise<Candle[]>>() }));

export const mergeCandles = (held: Candle[], fresh: Candle[], sinceSec: number): Candle[] => {
  const m = new Map<number, Candle>();
  for (const c of held) m.set(c.t, c);
  for (const c of fresh) m.set(c.t, c); // newer data replaces the (possibly still forming) candle we held
  return [...m.values()].filter((c) => c.t >= sinceSec).sort((a, b) => a.t - b.t);
};

type OhlcvResponse = { data: { attributes: { ohlcv_list: number[][] } } };
export const recentLimit = (nowSec: number, lastT: number) => Math.min(1000, Math.max(5, Math.ceil((nowSec - lastT) / CANDLE_SEC) + 4));

/** 5m candles (quote-token volume), `lookbackDays` back. Same contract as getPoolOhlcv({timeframe:"minute", aggregate:5}), at a fraction of the calls. */
export function getCandles5m(address: string, lookbackDays: number): Promise<Candle[]> {
  const { entries, inflight } = books();
  const key = `${address}:${lookbackDays}`;
  const e = entries.get(key);
  const now = Date.now();
  if (e && now - e.fetchedAt < TTL.ohlcv5m) return Promise.resolve(e.candles);
  const pending = inflight.get(key);
  if (pending) return pending;
  const p = (async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const sinceSec = nowSec - lookbackDays * 86400;
    try {
      if (!e || e.candles.length === 0 || now - e.fullAt > FULL_REFETCH_MS) {
        const full = await getPoolOhlcv(address, { timeframe: "minute", aggregate: 5, lookbackDays });
        entries.set(key, { candles: full, fullAt: Date.now(), fetchedAt: Date.now() });
        return full;
      }
      const lastT = e.candles[e.candles.length - 1].t;
      const path = `/onchain/networks/solana/pools/${address}/ohlcv/minute?aggregate=5&before_timestamp=${nowSec + 1}&limit=${recentLimit(nowSec, lastT)}&currency=token&include_empty_intervals=false`;
      const r = await cg<OhlcvResponse>(path, 0);
      const fresh: Candle[] = r.data.attributes.ohlcv_list.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }));
      const merged = mergeCandles(e.candles, fresh, sinceSec);
      entries.set(key, { candles: merged, fullAt: e.fullAt, fetchedAt: Date.now() });
      return merged;
    } catch (err) {
      if (e && now - e.fetchedAt < MAX_STALE_MS) return e.candles; // keep the last good history for a while, the board's asOf still tells the truth
      throw err;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

/** When (unix s) the history we hold for this pool was last refreshed from CoinGecko, or null. */
export const candlesFetchedAtSec = (address: string, lookbackDays: number): number | null => {
  const e = books().entries.get(`${address}:${lookbackDays}`);
  return e ? Math.floor(e.fetchedAt / 1000) : null;
};
export const INDEXING_LAG_SEC = 120;
