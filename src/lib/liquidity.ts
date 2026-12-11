// Effective liquidity for fee income (MODEL INPUT built from MEASURED on-chain tick data).
// The Whirlpool account's `liquidity` is the liquidity at ONE tick. It jumps whenever the price crosses an initialized tick, so a fee APR
// computed from it flips between reads. Here the full profile L(tick) is rebuilt from the tick arrays (one getMultipleAccounts per pool, the
// pool account included so L_now and the arrays come from the same slot) and every 5m candle's volume is divided by the harmonic mean of L over
// the ticks that candle traversed. See tickProfile.ts for the math.
import { getTickArrayAddress, getFixedTickArrayDecoder, getDynamicTickArrayDecoder, FIXED_TICK_ARRAY_DISCRIMINATOR, DYNAMIC_TICK_ARRAY_DISCRIMINATOR } from "@orca-so/whirlpools-client";
import type { Address } from "@solana/kit";
import { cached } from "./cache";
import { TTL, WHIRLPOOL_PROGRAM_ID } from "./config";
import type { Candle } from "./coingecko";
import { decodeOracleAccount, decodeWhirlpool, getMultipleAccounts, liquidityReal, oracleAddressFor, tickFromPrice, type OracleState, type WhirlpoolState } from "./orca";
import { gstate } from "./gstate";
import {
  aggregateLeff,
  arrayStartIndex,
  buildProfile,
  candleLiquidity,
  isUnstable,
  levelAt,
  LEFF_FLAG_THRESHOLD,
  MIN_LEFF_CANDLES,
  MIN_LEFF_VOLUME_SHARE,
  spanStats,
  TICK_ARRAY_SIZE,
  type CandleL,
  type Profile,
  type TickArrayLite,
} from "./tickProfile";

export const MAX_TICK_ARRAYS = 40; // upper bound on arrays fetched per pool (one RPC call; each is <= 10 KB)
export const LEFF_WINDOW_SEC = 24 * 3600;
export const LEFF_ASSUMPTION = "today's liquidity distribution is assumed to equal the distribution that was present over the last 24h";

const same = (a: Uint8Array, b: Uint8Array) => a.length >= b.length && b.every((x, i) => a[i] === x);

/** Decode one tick-array account (fixed 9,988-byte layout or the newer dynamic layout) into its initialized ticks. Throws on a foreign account. */
export function decodeTickArray(data: Uint8Array, spacing: number, whirlpool: string): TickArrayLite {
  let start: number;
  let owner: string;
  const ticks: TickArrayLite["ticks"] = [];
  if (same(data, FIXED_TICK_ARRAY_DISCRIMINATOR)) {
    const a = getFixedTickArrayDecoder().decode(data);
    start = a.startTickIndex;
    owner = a.whirlpool;
    a.ticks.forEach((t, i) => {
      if (t.initialized) ticks.push({ index: start + i * spacing, net: t.liquidityNet, gross: t.liquidityGross });
    });
  } else if (same(data, DYNAMIC_TICK_ARRAY_DISCRIMINATOR)) {
    const a = getDynamicTickArrayDecoder().decode(data);
    start = a.startTickIndex;
    owner = a.whirlpool;
    a.ticks.forEach((t, i) => {
      if (t.__kind === "Initialized") ticks.push({ index: start + i * spacing, net: t.fields[0].liquidityNet, gross: t.fields[0].liquidityGross });
    });
  } else throw new Error("account is not a Whirlpool tick array");
  if (owner !== whirlpool) throw new Error("tick array belongs to a different pool");
  return { start, ticks };
}

export type LiquiditySnapshot = {
  address: string;
  asOf: string;
  slot: number;
  wp: WhirlpoolState; // read in the same getMultipleAccounts call as the tick arrays
  oracle: OracleState | null; // adaptive-fee Oracle account (same call, same slot); null for static pools or when it could not be decoded
  status: "ok" | "insufficient";
  reason: string | null; // why insufficient
  Lnow: number; // real units: the one-tick L from the account at asOf
  Leff: number; // real units: volume-weighted harmonic L over the last 24h of traded ticks; NaN when insufficient
  ratio: number; // Leff / Lnow
  flagged: boolean; // |ratio - 1| > LEFF_FLAG_THRESHOLD
  misstatementPct: number | null; // (Leff / Lnow - 1) x 100: how far one-tick L would put fee APR off the effective figure
  threshold: number;
  window: { fromSec: number; toSec: number; candles: number; candlesUsed: number; volumeQuote: number; volumeUsedShare: number };
  profile: {
    arraysRequested: number;
    arraysExisting: number;
    initializedTicks: number;
    coverage: { lo: number; hi: number };
    truncated: boolean;
    spanTicks: { lo: number; hi: number } | null; // ticks traversed in the 24h window
    spanMinL: number | null; // real units
    spanMaxL: number | null;
    up: { ticks: number; pricePct: number; LafterPct: number } | null; // next initialized tick above the current tick
    down: { ticks: number; pricePct: number; LafterPct: number } | null;
  };
  /** Per-candle L_c in REAL units over the whole 5m lookback (used by the regime table; not serialized to clients). */
  candlesL: { t: number; v: number; L: number | null }[];
};

export type LiquidityParams = {
  address: string;
  tickSpacing: number;
  decA: number;
  decB: number;
  flipped: boolean; // Orca token A is the CoinGecko quote token
  c5: Candle[]; // 5m candles (CoinGecko, quote-token volume)
  nowSec?: number;
};

const oracleCache = () => gstate("oracleAddr", () => new Map<string, string>());
async function oracleAddress(whirlpool: string): Promise<string> {
  const m = oracleCache();
  let a = m.get(whirlpool);
  if (!a) {
    a = await oracleAddressFor(whirlpool);
    m.set(whirlpool, a);
  }
  return a;
}

const toReal = (raw: number, decA: number, decB: number) => raw / 10 ** ((decA + decB) / 2);

/** Which tick arrays to fetch: everything the lookback candles touched plus one array of margin each side; capped, centered on the last close. */
export function planArrays(spacing: number, tLo: number, tHi: number, tCenter: number, max = MAX_TICK_ARRAYS): { starts: number[]; truncated: boolean } {
  const w = TICK_ARRAY_SIZE * spacing;
  let sMin = arrayStartIndex(Math.floor(Math.min(tLo, tCenter)), spacing) - w;
  let sMax = arrayStartIndex(Math.floor(Math.max(tHi, tCenter)), spacing) + w;
  let truncated = false;
  if ((sMax - sMin) / w + 1 > max) {
    truncated = true;
    const c = arrayStartIndex(Math.floor(tCenter), spacing);
    sMin = c - Math.floor(max / 2) * w;
    sMax = sMin + (max - 1) * w;
  }
  const starts: number[] = [];
  for (let s = sMin; s <= sMax; s += w) starts.push(s);
  return { starts, truncated };
}

export async function loadLiquidity(p: LiquidityParams): Promise<LiquiditySnapshot> {
  const nowSec = p.nowSec ?? Math.floor(Date.now() / 1000);
  const tickOf = (price: number) => tickFromPrice(p.flipped ? 1 / price : price, p.decA, p.decB);
  const c5 = p.c5.filter((c) => c.l > 0 && c.h > 0);
  const last = c5[c5.length - 1];
  let plan: { starts: number[]; truncated: boolean } = { starts: [], truncated: false };
  if (last) {
    let tLo = Infinity;
    let tHi = -Infinity;
    for (const c of c5) {
      for (const px of [c.l, c.h]) {
        const t = tickOf(px);
        if (t < tLo) tLo = t;
        if (t > tHi) tHi = t;
      }
    }
    plan = planArrays(p.tickSpacing, tLo, tHi, tickOf(last.c));
  }
  const arrayAddrs = await Promise.all(plan.starts.map(async (s) => (await getTickArrayAddress(p.address as Address, s))[0] as string));
  // ONE RPC call: the pool account first, then its Oracle PDA (absent for static-fee pools), then every tick array, all read at the same slot.
  const oracleAddr = await oracleAddress(p.address);
  const res = await getMultipleAccounts([p.address, oracleAddr, ...arrayAddrs]);
  const wacc = res.accounts[0];
  if (!wacc) throw new Error(`Account not found: ${p.address}`);
  if (wacc.owner !== WHIRLPOOL_PROGRAM_ID) throw new Error(`${p.address} is not owned by the Orca Whirlpool program (owner ${wacc.owner})`);
  const wp = decodeWhirlpool(p.address, wacc.data, p.decA, p.decB, res.slot);
  if (wp.tickSpacing !== p.tickSpacing) throw new Error(`tick spacing mismatch for ${p.address}: account ${wp.tickSpacing}, expected ${p.tickSpacing}`);
  const Lnow = liquidityReal(wp.liquidityRaw, p.decA, p.decB);
  let oracle: OracleState | null = null;
  const oacc = res.accounts[1];
  if (wp.adaptive && oacc && oacc.owner === WHIRLPOOL_PROGRAM_ID) {
    try {
      oracle = decodeOracleAccount(oracleAddr, oacc.data);
    } catch {
      oracle = null; // the current adaptive component is simply not shown; nothing else depends on it
    }
  }
  const base = {
    address: p.address,
    asOf: new Date().toISOString(),
    slot: res.slot,
    wp,
    oracle,
    Lnow,
    threshold: LEFF_FLAG_THRESHOLD,
    candlesL: [] as LiquiditySnapshot["candlesL"],
  };
  const w24 = { fromSec: nowSec - LEFF_WINDOW_SEC, toSec: nowSec };
  const insufficient = (reason: string, extra?: Partial<LiquiditySnapshot["profile"]>, win?: Partial<LiquiditySnapshot["window"]>): LiquiditySnapshot => ({
    ...base,
    status: "insufficient",
    reason: `insufficient liquidity data: ${reason}`,
    Leff: NaN,
    ratio: NaN,
    flagged: false,
    misstatementPct: null,
    window: { ...w24, candles: 0, candlesUsed: 0, volumeQuote: 0, volumeUsedShare: 0, ...win },
    profile: { arraysRequested: plan.starts.length, arraysExisting: 0, initializedTicks: 0, coverage: { lo: 0, hi: 0 }, truncated: plan.truncated, spanTicks: null, spanMinL: null, spanMaxL: null, up: null, down: null, ...extra },
  });
  if (!last) return insufficient("no 5-minute candles to place the traded price span");

  let arrays: (TickArrayLite | null)[];
  try {
    arrays = res.accounts.slice(2).map((a, i) => {
      if (!a) return null; // never initialized: no positions have a tick here
      if (a.owner !== WHIRLPOOL_PROGRAM_ID) throw new Error("tick array account has the wrong owner");
      const arr = decodeTickArray(a.data, p.tickSpacing, p.address);
      if (arr.start !== plan.starts[i]) throw new Error("tick array start index mismatch");
      return arr;
    });
  } catch (e) {
    return insufficient(`could not decode tick arrays (${(e as Error).message})`);
  }
  const w = TICK_ARRAY_SIZE * p.tickSpacing;
  const coverage = { lo: plan.starts[0], hi: plan.starts[plan.starts.length - 1] + w - 1 };
  const prof = buildProfile({ tickCurrent: wp.tickCurrentIndex, Lnow: wp.liquidityRaw, arrays, coverage });
  if (!prof.ok) return insufficient(`tick-array self-check failed: ${prof.reason}`, { arraysExisting: arrays.filter(Boolean).length, coverage });

  const all: CandleL[] = candleLiquidity(prof, c5, tickOf);
  const agg = aggregateLeff(all, (c) => c.t >= w24.fromSec && c.t <= w24.toSec);
  const share = agg.volume > 0 ? agg.volumeUsed / agg.volume : 0;
  // Traded tick span in the window (for the drawer: how much L varies over it).
  const cands24 = c5.filter((c) => c.t >= w24.fromSec && c.v > 0);
  let span: { lo: number; hi: number } | null = null;
  for (const c of cands24) {
    const a = tickOf(Math.min(c.l, c.o, c.c));
    const b = tickOf(Math.max(c.h, c.o, c.c));
    const lo = Math.floor(Math.min(a, b));
    const hi = Math.floor(Math.max(a, b));
    span = span ? { lo: Math.min(span.lo, lo), hi: Math.max(span.hi, hi) } : { lo, hi };
  }
  const st = span ? spanStats(prof, span.lo, span.hi) : null;
  const fromRaw = (x: number) => toReal(x, p.decA, p.decB);
  const neighbor = (dir: 1 | -1) => {
    const cur = wp.tickCurrentIndex;
    let k = -1;
    if (dir === 1) k = prof.ticks.findIndex((t) => t > cur);
    else for (let i = prof.ticks.length - 1; i >= 0; i--) if (prof.ticks[i] <= cur) { k = i; break; }
    if (k < 0) return null;
    const t = prof.ticks[k];
    const after = dir === 1 ? levelAt(prof, t) : levelAt(prof, t - 1);
    return { ticks: Math.abs(t - cur), pricePct: (1.0001 ** Math.abs(t - cur) - 1) * 100, LafterPct: wp.liquidityRaw > 0n ? (Number(after) / Number(wp.liquidityRaw) - 1) * 100 : NaN };
  };
  const profile: LiquiditySnapshot["profile"] = {
    arraysRequested: arrays.length,
    arraysExisting: prof.arraysExisting,
    initializedTicks: prof.ticks.length,
    coverage,
    truncated: plan.truncated,
    spanTicks: span,
    spanMinL: st ? fromRaw(st.min) : null,
    spanMaxL: st ? fromRaw(st.max) : null,
    up: neighbor(1),
    down: neighbor(-1),
  };
  const candlesL = all.map((c) => ({ t: c.t, v: c.v, L: c.L === null ? null : fromRaw(c.L) }));
  const win = { ...w24, candles: agg.candles, candlesUsed: agg.candlesUsed, volumeQuote: agg.volume, volumeUsedShare: share };
  if (agg.candles < MIN_LEFF_CANDLES) return { ...insufficient(`only ${agg.candles} five-minute candles with volume in the last 24h (need ${MIN_LEFF_CANDLES})`, profile, win), candlesL };
  if (!(share >= MIN_LEFF_VOLUME_SHARE) || !Number.isFinite(agg.Leff)) return { ...insufficient(`only ${(share * 100).toFixed(0)}% of the 24h volume traded where the pool had liquidity data (need ${MIN_LEFF_VOLUME_SHARE * 100}%)`, profile, win), candlesL };
  const Leff = fromRaw(agg.Leff);
  return {
    ...base,
    status: "ok",
    reason: null,
    Leff,
    ratio: Leff / Lnow,
    flagged: isUnstable(Leff, Lnow),
    misstatementPct: (Leff / Lnow - 1) * 100,
    window: win,
    profile,
    candlesL,
  };
}

/** Shared per pool for TTL.core: the board, the pool page and the comparison table all read the same snapshot. */
export const getLiquidity = (p: LiquidityParams) => cached(`liq:${p.address}`, TTL.core, () => loadLiquidity(p));

/** Effective L (real units) for an arbitrary candle subset, e.g. one regime; NaN with `ok:false` when too little data. */
export function leffForSubset(liq: Pick<LiquiditySnapshot, "candlesL">, pred: (t: number) => boolean): { ok: boolean; Leff: number; candles: number; volumeShare: number } {
  const agg = aggregateLeff(liq.candlesL.map((c) => ({ t: c.t, v: c.v, L: c.L, outside: false })), (c) => pred(c.t));
  const share = agg.volume > 0 ? agg.volumeUsed / agg.volume : 0;
  const ok = agg.candles >= MIN_LEFF_CANDLES && share >= MIN_LEFF_VOLUME_SHARE && Number.isFinite(agg.Leff);
  return { ok, Leff: ok ? agg.Leff : NaN, candles: agg.candles, volumeShare: share };
}
