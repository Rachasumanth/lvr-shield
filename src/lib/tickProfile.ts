// Pure liquidity-profile math for an Orca Whirlpool (no I/O, no imports): reconstruct L(tick) from tick-array data and aggregate it
// into an effective liquidity for fee income.
//
// Orca convention (verified against the Whirlpool program: swap() applies `liquidity += liquidity_net` when the price crosses an
// initialized tick UPWARD and `liquidity -= liquidity_net` when it crosses DOWNWARD; a position adds +ell at its lower tick and -ell at its upper tick):
//   L(k) = liquidity active while tick_current_index == k = sum of liquidityNet over initialized ticks t <= k  (+ base from ticks left of the window).
// We anchor on the account's own `liquidity` (= L at tick_current_index) and walk outward, so the unknown base below the window cancels:
//   L(k) = L_now + sum_{cur < t <= k} net(t)        (k above the current tick)
//   L(k) = L_now - sum_{k < t <= cur} net(t)        (k below the current tick)
//
// Fee income of a swap of quote volume dV at price p is fee * dV, shared by L(p) active liquidity, so fee per unit liquidity is fee * dV / L(p).
// Aggregating over a price path therefore averages 1/L, i.e. a HARMONIC mean of L over the ticks traversed.

export const TICK_ARRAY_SIZE = 88;
export const arrayStartIndex = (tick: number, spacing: number) => {
  const w = TICK_ARRAY_SIZE * spacing;
  return Math.floor(tick / w) * w;
};

export type InitTick = { index: number; net: bigint; gross: bigint };
/** One tick array reduced to its initialized ticks. `null` in a list of arrays = account does not exist (no initialized ticks). */
export type TickArrayLite = { start: number; ticks: InitTick[] };

export type Profile = {
  ok: true;
  tickCurrent: number;
  Lnow: bigint;
  ticks: number[]; // sorted initialized tick indexes
  nets: bigint[];
  cum: bigint[]; // cum[j] = sum of nets[0..j-1]; L(k) = L0 + cum[count(ticks <= k)]
  L0: bigint; // liquidity below the first initialized tick of the window
  minL: bigint;
  coverage: { lo: number; hi: number }; // tick range for which arrays were requested (inclusive)
  arraysRequested: number;
  arraysExisting: number;
};
export type ProfileFailure = { ok: false; reason: string };

/** Number of elements in sorted `a` that are <= x. */
function upperBound(a: number[], x: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function buildProfile(a: { tickCurrent: number; Lnow: bigint; arrays: (TickArrayLite | null)[]; coverage: { lo: number; hi: number } }): Profile | ProfileFailure {
  if (a.Lnow < 0n) return { ok: false, reason: "negative active liquidity on the account" };
  const all: InitTick[] = [];
  let existing = 0;
  for (const arr of a.arrays) {
    if (!arr) continue; // uninitialized array: no initialized ticks, L is unchanged across it
    existing++;
    all.push(...arr.ticks);
  }
  all.sort((x, y) => x.index - y.index);
  for (let i = 0; i < all.length; i++) {
    const t = all[i];
    if (i > 0 && all[i - 1].index === t.index) return { ok: false, reason: `tick ${t.index} appears twice (duplicate tick arrays)` };
    const abs = t.net < 0n ? -t.net : t.net;
    if (t.gross < abs) return { ok: false, reason: `tick ${t.index}: |liquidityNet| exceeds liquidityGross (corrupt tick data)` };
  }
  const ticks = all.map((t) => t.index);
  const nets = all.map((t) => t.net);
  const cum: bigint[] = [0n];
  for (const n of nets) cum.push(cum[cum.length - 1] + n);
  // Walk outward from the current tick: L0 = L_now minus everything crossed on the way down to the window's left edge.
  const nAtCur = upperBound(ticks, a.tickCurrent);
  const L0 = a.Lnow - cum[nAtCur];
  let minL = L0;
  for (let j = 1; j < cum.length; j++) {
    const L = L0 + cum[j];
    if (L < minL) minL = L;
  }
  const p: Profile = { ok: true, tickCurrent: a.tickCurrent, Lnow: a.Lnow, ticks, nets, cum, L0, minL, coverage: a.coverage, arraysRequested: a.arrays.length, arraysExisting: existing };
  // Self-check 1: the reconstruction must reproduce the account's liquidity at the current tick.
  if (levelAt(p, a.tickCurrent) !== a.Lnow) return { ok: false, reason: "reconstructed liquidity at the current tick differs from the account's liquidity" };
  // Self-check 2: liquidity can never be negative anywhere (a sign error or missing/foreign tick data shows up here).
  if (minL < 0n) return { ok: false, reason: `reconstructed liquidity goes negative (${minL}) inside the fetched window: tick data inconsistent with the account` };
  return p;
}

/** L (raw units) active at tick k. Outside the fetched window L is held at the edge value ("unchanged across missing arrays"). */
export function levelAt(p: Profile, k: number): bigint {
  return p.L0 + p.cum[upperBound(p.ticks, k)];
}

export type SpanStats = {
  hm: number; // harmonic mean of L over the ticks with L > 0 (raw units); NaN if none
  ticks: number; // ticks in the span
  zeroTicks: number; // ticks with no liquidity (no fees can be earned there; excluded from the mean)
  min: number;
  max: number;
  outside: number; // ticks of the span outside the fetched window (held at the edge value)
};

/** Harmonic mean of L over integer ticks ka..kb inclusive (piecewise-constant profile, O(log n + crossings)). */
export function spanStats(p: Profile, ka: number, kb: number): SpanStats {
  if (kb < ka) [ka, kb] = [kb, ka];
  const total = kb - ka + 1;
  let j = upperBound(p.ticks, ka);
  let L = p.L0 + p.cum[j];
  let pos = ka;
  let inv = 0;
  let pos0 = 0;
  let zero = 0;
  let min = Infinity;
  let max = -Infinity;
  const seg = (len: number, level: bigint) => {
    const x = Number(level);
    if (x < min) min = x;
    if (x > max) max = x;
    if (level > 0n) {
      inv += len / x;
      pos0 += len;
    } else zero += len;
  };
  while (j < p.ticks.length && p.ticks[j] <= kb) {
    seg(p.ticks[j] - pos, L);
    pos = p.ticks[j];
    L += p.nets[j];
    j++;
  }
  seg(kb - pos + 1, L);
  const outside = Math.max(0, p.coverage.lo - ka) + Math.max(0, kb - p.coverage.hi);
  return { hm: pos0 > 0 ? pos0 / inv : NaN, ticks: total, zeroTicks: zero, min, max, outside: Math.min(total, outside) };
}

// ---------- Per-candle effective liquidity and its volume-weighted aggregate ----------
export type CandleInput = { t: number; o: number; h: number; l: number; c: number; v: number };
export type CandleL = { t: number; v: number; L: number | null; outside: boolean }; // L = harmonic mean over the candle's traversed ticks (raw units); null = no liquidity there

/**
 * For each candle: ticks spanned = floor(tick(low)) .. floor(tick(high)) (zero width -> that single tick), L_c = harmonic mean of L over them.
 * `tickOf` maps a price (quote per base) to an Orca tick index (handles the A/B flip).
 */
export function candleLiquidity(p: Profile, candles: CandleInput[], tickOf: (price: number) => number): CandleL[] {
  const out: CandleL[] = [];
  for (const c of candles) {
    const lo = Math.min(c.l, c.o, c.c, c.h);
    const hi = Math.max(c.h, c.o, c.c, c.l);
    if (!(lo > 0) || !(c.v >= 0)) continue;
    const t1 = tickOf(lo);
    const t2 = tickOf(hi);
    if (!Number.isFinite(t1) || !Number.isFinite(t2)) continue;
    const s = spanStats(p, Math.floor(Math.min(t1, t2)), Math.floor(Math.max(t1, t2)));
    out.push({ t: c.t, v: c.v, L: Number.isFinite(s.hm) ? s.hm : null, outside: s.outside > 0 });
  }
  return out;
}

export type LeffAgg = {
  Leff: number; // raw units; NaN when there is no usable volume
  volume: number; // quote volume of the selected candles
  volumeUsed: number; // quote volume of candles with a defined L_c
  candles: number; // selected candles with volume > 0
  candlesUsed: number;
  feeSumPerFee: number; // sum_c v_c / L_c  (fee per unit L = lpFee * this)
};

/** L_eff = sum(v_c) / sum(v_c / L_c) over the selected candles (volume-weighted harmonic mean), i.e. the single L giving the same fee per unit liquidity. */
export function aggregateLeff(list: CandleL[], pred: (c: CandleL) => boolean = () => true): LeffAgg {
  let volume = 0;
  let volumeUsed = 0;
  let inv = 0;
  let candles = 0;
  let candlesUsed = 0;
  for (const c of list) {
    if (!pred(c) || !(c.v > 0)) continue;
    candles++;
    volume += c.v;
    if (c.L !== null && c.L > 0) {
      volumeUsed += c.v;
      inv += c.v / c.L;
      candlesUsed++;
    }
  }
  return { Leff: inv > 0 ? volumeUsed / inv : NaN, volume, volumeUsed, candles, candlesUsed, feeSumPerFee: inv };
}

// ---------- Decision thresholds ----------
export const LEFF_FLAG_THRESHOLD = 0.25; // flag when |L_eff / L_now - 1| exceeds this
export const MIN_LEFF_CANDLES = 6; // fewer candles with volume and L_eff is reported as insufficient
export const MIN_LEFF_VOLUME_SHARE = 0.9; // share of the selected volume that must sit on candles with a defined L_c

/** Relative misstatement of fee APR if the one-tick L were used instead of L_eff: fee APR ~ 1/L, so one-tick / effective = L_eff / L_now. */
export const oneTickMisstatement = (Leff: number, Lnow: number) => Leff / Lnow - 1;
export const isUnstable = (Leff: number, Lnow: number) => Number.isFinite(Leff) && Lnow > 0 && Math.abs(Leff / Lnow - 1) > LEFF_FLAG_THRESHOLD;
