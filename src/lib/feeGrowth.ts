// Realized LP fee per unit of liquidity from the Whirlpool account's fee_growth_global_{a,b}, and the same quantity modeled from volume.
//
// UNITS (derivation).
//  * fee_growth_global_a / _b are u128 Q64.64 numbers. On every swap the program adds  lp_fee_in_token / L_active  (L_active = raw liquidity of the pool
//    at that moment, the fee is the part left after the protocol share) shifted by 64 bits. So  fg / 2^64  =  RAW token units (the token's smallest unit)
//    earned per ONE unit of RAW liquidity, cumulative since pool creation, separately for token A and token B.
//  * A position that is in range for the whole interval and holds raw liquidity l earns  l * (fg_end - fg_start) / 2^64  raw token units.
//  * Real units: L_real = L_raw / 10^((decA+decB)/2) (liquidityReal in orca.ts), token amounts real = raw / 10^dec. Hence per unit of REAL L:
//        fee_A_real = dfgA / 2^64 * 10^((decB - decA)/2)      fee_B_real = dfgB / 2^64 * 10^((decA - decB)/2)
//    (raw_per_rawL * 10^((decA+decB)/2) / 10^decA = 10^((decB-decA)/2), and symmetrically for B.)
//  * Both are converted to QUOTE-token units (the CoinGecko quote, same unit as the model's L, volume and fee per L): when Orca A is the base token
//    (not flipped) quote = B, so  quote = fee_A_real * P + fee_B_real  with P = quote per base; when flipped, A is the quote token and
//    quote = fee_A_real + fee_B_real * P.  P is the interval's mid price (each segment between two samples uses the mean of its end prices).
//  * The counters wrap modulo 2^128, so every delta is taken modulo 2^128.
import type { Candle } from "./coingecko";

export const Q64_BIG = 1n << 64n;
export const U128 = 1n << 128n;
export const SEC_PER_YEAR_365 = 365 * 86400;
export const MIN_WINDOW_SEC = 6 * 3600; // a window shorter than this is shown but never drives the effective fee
export const MAX_WINDOW_SEC = 24 * 3600;
export const MIN_COMPUTE_WINDOW_SEC = 10 * 60; // below this nothing is computed ("window too short, N minutes so far")
export const MAX_SAMPLE_AGE_SEC = 30 * 60; // the newest sample must be this fresh for the window to describe "now"
export const CANDLE_SEC = 300;
export const FEE_MULT_MIN = 1;
export const FEE_MULT_MAX = 6;

/** One persisted reading of a pool account. Big integers are decimal strings so JSON round-trips exactly. */
export type FgSample = {
  t: number; // unix ms (wall clock when the RPC response was received)
  slot: number;
  fa: string; // fee_growth_global_a (u128, Q64.64)
  fb: string; // fee_growth_global_b
  L: string; // active liquidity, raw u128
  sp: string; // sqrt price, Q64.64 u128
};

/** (later - earlier) modulo 2^128: correct across a counter wrap. */
export const deltaU128 = (later: bigint, earlier: bigint): bigint => (((later - earlier) % U128) + U128) % U128;

/** Fee growth (Q64.64 delta) to real token units per unit of REAL liquidity. `own`/`other` are the token's own and the other token's decimals. */
export function feeGrowthToRealPerL(delta: bigint | number, ownDecimals: number, otherDecimals: number): number {
  return (Number(delta) / Number(Q64_BIG)) * 10 ** ((otherDecimals - ownDecimals) / 2);
}

const priceOrca = (sp: number, decA: number, decB: number) => (sp / Number(Q64_BIG)) ** 2 * 10 ** (decA - decB); // B per A

export type Orient = { decA: number; decB: number; flipped: boolean };
/** CG-orientation price (quote per base) from an Orca sqrtPrice (Q64.64 as a Number). */
export const priceCg = (sp: number, o: Orient) => {
  const p = priceOrca(sp, o.decA, o.decB);
  return o.flipped ? 1 / p : p;
};

type Knot = { tMs: number; cumA: number; cumB: number; sp: number };

/** Cumulative (unwrapped) fee growth since the first sample, as Numbers measured from the first sample's counters. */
function cumulative(samples: FgSample[]): { tMs: number; cumA: bigint; cumB: bigint; sp: number }[] {
  const out: { tMs: number; cumA: bigint; cumB: bigint; sp: number }[] = [];
  let a = 0n;
  let b = 0n;
  let prevA = 0n;
  let prevB = 0n;
  samples.forEach((s, i) => {
    const fa = BigInt(s.fa);
    const fb = BigInt(s.fb);
    if (i > 0) {
      a += deltaU128(fa, prevA);
      b += deltaU128(fb, prevB);
    }
    prevA = fa;
    prevB = fb;
    out.push({ tMs: s.t, cumA: a, cumB: b, sp: Number(BigInt(s.sp)) });
  });
  return out;
}

/** Linear interpolation of the cumulative counters and the sqrt price at time tMs (must lie inside the sample span). */
function knotAt(cum: ReturnType<typeof cumulative>, tMs: number): Knot {
  let hi = cum.findIndex((c) => c.tMs >= tMs);
  if (hi < 0) hi = cum.length - 1;
  if (hi === 0) return { tMs, cumA: Number(cum[0].cumA), cumB: Number(cum[0].cumB), sp: cum[0].sp };
  const lo = cum[hi - 1];
  const up = cum[hi];
  const f = up.tMs === lo.tMs ? 1 : Math.min(1, Math.max(0, (tMs - lo.tMs) / (up.tMs - lo.tMs)));
  return { tMs, cumA: Number(lo.cumA) + Number(up.cumA - lo.cumA) * f, cumB: Number(lo.cumB) + Number(up.cumB - lo.cumB) * f, sp: lo.sp + (up.sp - lo.sp) * f };
}

export type RealizedFee = { quotePerL: number; legA: number; legB: number; segments: number };

/** Realized LP fee per unit of real liquidity in quote units between fromMs and toMs (both inside the sample span). */
export function realizedFeePerL(samples: FgSample[], fromMs: number, toMs: number, o: Orient): RealizedFee | null {
  if (samples.length < 2 || !(toMs > fromMs)) return null;
  if (fromMs < samples[0].t || toMs > samples[samples.length - 1].t) return null;
  const cum = cumulative(samples);
  const inner = cum.filter((c) => c.tMs > fromMs && c.tMs < toMs).map((c) => ({ tMs: c.tMs, cumA: Number(c.cumA), cumB: Number(c.cumB), sp: c.sp }));
  const knots: Knot[] = [knotAt(cum, fromMs), ...inner, knotAt(cum, toMs)];
  let quote = 0;
  let legA = 0;
  let legB = 0;
  for (let i = 1; i < knots.length; i++) {
    const k0 = knots[i - 1];
    const k1 = knots[i];
    const a = feeGrowthToRealPerL(k1.cumA - k0.cumA, o.decA, o.decB);
    const b = feeGrowthToRealPerL(k1.cumB - k0.cumB, o.decB, o.decA);
    const pMid = (priceCg(k0.sp, o) + priceCg(k1.sp, o)) / 2;
    // not flipped: A = base, B = quote. flipped: A = quote, B = base.
    const qa = o.flipped ? a : a * pMid;
    const qb = o.flipped ? b * pMid : b;
    legA += qa;
    legB += qb;
    quote += qa + qb;
  }
  return { quotePerL: quote, legA, legB, segments: knots.length - 1 };
}

export type WindowPick =
  | { ok: true; fromSec: number; toSec: number; lengthSec: number; samples: number; maxGapSec: number; firstSlot: number; lastSlot: number }
  | { ok: false; reason: string; minutesSoFar: number; samples: number };

/**
 * Trailing window for the check. End: the newest sample, floored to a 5-minute boundary and never later than `lastCandleSec` (the open time of the
 * newest 5m candle, which may still be forming, so it is excluded). Start: the oldest sample, or 24h before the end, rounded UP to a 5m boundary.
 * Both ends are on candle boundaries, so the candles inside the window are whole and no volume has to be pro-rated.
 * `lastCandleSec` is the latest candle OPEN time known to be complete and published (see FeeCheckInput.completeBeforeSec).
 */
export function selectWindow(samples: FgSample[], nowMs: number, lastCandleSec: number | null): WindowPick {
  const n = samples.length;
  if (n < 2) return { ok: false, reason: n === 0 ? "no fee-growth samples stored yet" : "only one fee-growth sample stored so far", minutesSoFar: 0, samples: n };
  const first = samples[0];
  const last = samples[n - 1];
  const minutesSoFar = (last.t - first.t) / 60_000;
  if (nowMs - last.t > MAX_SAMPLE_AGE_SEC * 1000) return { ok: false, reason: `newest fee-growth sample is ${((nowMs - last.t) / 60_000).toFixed(0)} min old (sampler not running?)`, minutesSoFar, samples: n };
  let toSec = Math.floor(last.t / 1000 / CANDLE_SEC) * CANDLE_SEC;
  if (lastCandleSec != null) toSec = Math.min(toSec, lastCandleSec);
  const fromSec = Math.ceil(Math.max(first.t / 1000, toSec - MAX_WINDOW_SEC) / CANDLE_SEC) * CANDLE_SEC;
  const len = toSec - fromSec;
  if (len < MIN_COMPUTE_WINDOW_SEC) return { ok: false, reason: `window too short, ${Math.max(0, minutesSoFar).toFixed(0)} minutes so far`, minutesSoFar, samples: n };
  const inWin = samples.filter((s) => s.t >= fromSec * 1000 && s.t <= toSec * 1000);
  let maxGap = 0;
  for (let i = 1; i < inWin.length; i++) maxGap = Math.max(maxGap, (inWin[i].t - inWin[i - 1].t) / 1000);
  return { ok: true, fromSec, toSec, lengthSec: len, samples: inWin.length, maxGapSec: Math.round(maxGap), firstSlot: first.slot, lastSlot: last.slot };
}

/** Modeled LP fee per unit of real liquidity over [fromSec, toSec): lpFee * volume / L_eff, with the 5m candles opened inside the window. */
export function modeledFeePerL(c5: Candle[], fromSec: number, toSec: number, lpFeeBase: number, Leff: number): { quotePerL: number; volumeQuote: number; candles: number } {
  let vol = 0;
  let n = 0;
  for (const c of c5) {
    if (c.t >= fromSec && c.t < toSec) {
      vol += c.v;
      n++;
    }
  }
  return { quotePerL: Leff > 0 ? (lpFeeBase * vol) / Leff : NaN, volumeQuote: vol, candles: n };
}

export type FeeCheck = {
  status: "ok" | "short" | "unavailable";
  reason: string | null; // why not a full check; for "short" this reads "window too short, N minutes so far"
  sufficient: boolean; // window >= MIN_WINDOW_SEC: usable as the effective fee
  minWindowMin: number;
  window: { fromSec: number; toSec: number; lengthSec: number; samples: number; maxGapSec: number; firstSlot: number; lastSlot: number } | null;
  samplesStored: number;
  /** [MEASURED] fee_growth_global delta, converted to quote units per unit of real liquidity. */
  realized: { quotePerL: number; quotePerLPerYear: number; legBaseShare: number | null } | null;
  /** [MODEL ESTIMATE] base LP fee * window volume / L_eff. */
  modeled: { quotePerL: number; quotePerLPerYear: number; volumeQuote: number; candles: number; lpFeeBase: number; Leff: number } | null;
  ratio: number | null; // realized / modeled
};

export type FeeCheckInput = {
  samples: FgSample[];
  nowMs: number;
  c5: Candle[];
  Leff: number; // NaN = insufficient liquidity data
  lpFeeBase: number; // base fee * (1 - protocol share)
  orient: Orient;
  /**
   * Every 5m candle opening before this time (unix s) is complete and already published by CoinGecko, so a quiet pool's missing candles really are zero
   * volume. Normally the time the candles were fetched minus 2 minutes of indexing lag, floored to 5 minutes. When omitted, the window ends at the open time
   * of the newest candle we hold (which excludes a possibly still-forming candle but also trims quiet time off thin pools).
   */
  completeBeforeSec?: number | null;
};

export function computeFeeCheck(i: FeeCheckInput): FeeCheck {
  const empty = { minWindowMin: MIN_WINDOW_SEC / 60, samplesStored: i.samples.length, window: null, realized: null, modeled: null, ratio: null, sufficient: false };
  const lastCandle = i.c5.length ? i.c5[i.c5.length - 1].t : null;
  const w = selectWindow(i.samples, i.nowMs, i.completeBeforeSec ?? lastCandle);
  if (!w.ok) return { ...empty, status: "unavailable", reason: w.reason };
  const window = { fromSec: w.fromSec, toSec: w.toSec, lengthSec: w.lengthSec, samples: w.samples, maxGapSec: w.maxGapSec, firstSlot: w.firstSlot, lastSlot: w.lastSlot };
  const r = realizedFeePerL(i.samples, w.fromSec * 1000, w.toSec * 1000, i.orient);
  if (!r) return { ...empty, window, status: "unavailable", reason: "could not interpolate fee growth across the window" };
  const yr = SEC_PER_YEAR_365 / w.lengthSec;
  const realized = { quotePerL: r.quotePerL, quotePerLPerYear: r.quotePerL * yr, legBaseShare: r.quotePerL > 0 ? (i.orient.flipped ? r.legB : r.legA) / r.quotePerL : null };
  const sufficient = w.lengthSec >= MIN_WINDOW_SEC;
  const m = modeledFeePerL(i.c5, w.fromSec, w.toSec, i.lpFeeBase, i.Leff);
  const modeled = Number.isFinite(m.quotePerL) ? { quotePerL: m.quotePerL, quotePerLPerYear: m.quotePerL * yr, volumeQuote: m.volumeQuote, candles: m.candles, lpFeeBase: i.lpFeeBase, Leff: i.Leff } : null;
  const ratio = modeled && modeled.quotePerL > 0 && realized.quotePerL >= 0 ? realized.quotePerL / modeled.quotePerL : null;
  const short = `window too short, ${(w.lengthSec / 60).toFixed(0)} minutes so far (need ${MIN_WINDOW_SEC / 3600}h)`;
  const why = !modeled ? "modeled fee unavailable (insufficient liquidity data for L_eff)" : ratio == null ? "no volume in the window" : null;
  return { status: sufficient ? "ok" : "short", reason: !sufficient ? short : why, sufficient: sufficient && ratio != null, minWindowMin: MIN_WINDOW_SEC / 60, samplesStored: i.samples.length, window, realized, modeled, ratio };
}
