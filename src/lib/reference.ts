import { getCoinChart, getRwaChart, getRwaTickers, getSimpleUsd, type RwaTickers } from "./coingecko";

// Terminology is locked: "CoinGecko Global Multi-Venue / Multi-Issuer Reference Price".
export const REFERENCE_LABEL = "CoinGecko Global Multi-Venue / Multi-Issuer Reference Price";

export type RefSpec = { baseCoinId: string | null; quoteCoinId: string | null; rwaId?: string };

const STABLE_ONE = new Set(["usd-coin"]);

function nearest(series: [number, number][], tMs: number, maxGapMs: number, hint: { j: number }): number | null {
  if (!series.length) return null;
  let j = hint.j;
  while (j + 1 < series.length && Math.abs(series[j + 1][0] - tMs) <= Math.abs(series[j][0] - tMs)) j++;
  hint.j = j;
  return Math.abs(series[j][0] - tMs) <= maxGapMs ? series[j][1] : null;
}

/** Reference price of base in quote terms: refUSD(base) / refUSD(quote), sampled on the base series' timestamps. */
export async function referenceSeries(spec: RefSpec, days = 1): Promise<[number, number][]> {
  let baseUsd: [number, number][];
  if (spec.rwaId) baseUsd = (await getRwaChart(spec.rwaId, days)).tokenized_prices ?? [];
  else if (spec.baseCoinId) baseUsd = (await getCoinChart(spec.baseCoinId, days)).prices ?? [];
  else return [];
  if (!spec.quoteCoinId) return [];
  if (STABLE_ONE.has(spec.quoteCoinId)) return baseUsd;
  const quoteUsd = (await getCoinChart(spec.quoteCoinId, days)).prices ?? [];
  const hint = { j: 0 };
  const out: [number, number][] = [];
  for (const [t, p] of baseUsd) {
    const q = nearest(quoteUsd, t, 10 * 60_000, hint);
    if (q && q > 0) out.push([t, p / q]);
  }
  return out;
}

export type RefSnapshot = {
  label: string;
  source: string; // CoinGecko endpoint(s)
  baseUsd: number | null;
  quoteUsd: number | null;
  price: number | null; // base in quote terms
  venues?: { market: string; coinId?: string; last: number; usd: number; volumeUsd: number; spreadPct: number | null; stale: boolean }[];
  venueCount?: number;
  issuerCount?: number;
  rawFields: Record<string, unknown>; // exact CoinGecko JSON fields used (shown in the inspection drawer)
};

export async function referenceSnapshot(spec: RefSpec): Promise<RefSnapshot> {
  const ids = [spec.quoteCoinId, spec.rwaId ? null : spec.baseCoinId].filter((x): x is string => !!x);
  const simple = ids.length ? await getSimpleUsd(ids) : {};
  const quoteUsd = spec.quoteCoinId ? (STABLE_ONE.has(spec.quoteCoinId) ? (simple[spec.quoteCoinId] ?? 1) : (simple[spec.quoteCoinId] ?? null)) : null;
  let baseUsd: number | null = null;
  let tickers: RwaTickers | undefined;
  const raw: Record<string, unknown> = {};
  if (spec.rwaId) {
    tickers = await getRwaTickers(spec.rwaId);
    const live = tickers.tickers.filter((t) => !t.is_stale && !t.is_anomaly && t.converted_volume?.usd > 0);
    const vol = live.reduce((a, t) => a + t.converted_volume.usd, 0);
    baseUsd = vol > 0 ? live.reduce((a, t) => a + t.converted_last.usd * t.converted_volume.usd, 0) / vol : null;
    raw[`/rwas/${spec.rwaId}/tickers`] = live.slice(0, 5).map((t) => ({ market: t.market.identifier, converted_last: t.converted_last, converted_volume: t.converted_volume, is_stale: t.is_stale, is_anomaly: t.is_anomaly, timestamp: t.timestamp, coin_id: t.coin_id }));
  } else if (spec.baseCoinId) {
    baseUsd = simple[spec.baseCoinId] ?? null;
  }
  if (spec.baseCoinId && !spec.rwaId) raw[`/simple/price?ids=${spec.baseCoinId}`] = { [spec.baseCoinId]: { usd: baseUsd } };
  if (spec.quoteCoinId) raw[`/simple/price?ids=${spec.quoteCoinId}`] = { [spec.quoteCoinId]: { usd: quoteUsd } };
  const price = baseUsd && quoteUsd ? baseUsd / quoteUsd : null;
  const live = tickers?.tickers.filter((t) => !t.is_stale && !t.is_anomaly) ?? [];
  return {
    label: REFERENCE_LABEL,
    source: spec.rwaId ? `/rwas/${spec.rwaId}/tickers (volume-weighted across live venues) + /simple/price` : "/simple/price (global coin aggregate)",
    baseUsd,
    quoteUsd,
    price,
    venues: tickers
      ? live
          .map((t) => ({ market: t.market.name, coinId: t.coin_id, last: t.last, usd: t.converted_last.usd, volumeUsd: t.converted_volume.usd, spreadPct: t.bid_ask_spread_percentage, stale: t.is_stale }))
          .sort((a, b) => b.volumeUsd - a.volumeUsd)
          .slice(0, 8)
      : undefined,
    venueCount: tickers ? new Set(live.map((t) => t.market.identifier)).size : undefined,
    issuerCount: tickers ? new Set(live.map((t) => t.coin_id).filter(Boolean)).size : undefined,
    rawFields: raw,
  };
}
