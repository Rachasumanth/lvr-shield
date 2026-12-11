// "My positions": pure helpers (no I/O) for classifying, valuing and shaping a wallet's Orca Whirlpool positions.
// Everything here is deterministic and unit-tested. The chain reads live in positionsLoad.ts.
//
// Orientation: Orca orders a pool's tokens as A/B and quotes price as B per A. The curated pools were configured with a CoinGecko
// orientation (quote per base); `flipped` means CoinGecko's base is Orca's token B. Every number returned to the client is in the
// presentation orientation: price = quote per base, range = [lo, hi] in that unit.
import { composition, yieldModel, type YieldInputs } from "./lvr";

export const MAX_POSITIONS = 25;
export const SHOCKS_PCT = [-25, -10, 10, 25] as const;
export const POSITIONS_CACHE_MS = 30_000;
export const POSITIONS_CACHE_MAX = 200;

export type PositionState = "in-range" | "below-range" | "above-range";

/** Finite numbers pass through; NaN/Infinity become null so JSON never carries them. */
export const fin = (x: number | null | undefined): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

/** Orca rule: a position is active while tickLower <= currentTick < tickUpper. `flipped` reports the state in the presentation orientation (CoinGecko quote per base). */
export function classifyState(tickCurrent: number, tickLower: number, tickUpper: number, flipped = false): PositionState {
  if (tickCurrent >= tickLower && tickCurrent < tickUpper) return "in-range";
  const orcaBelow = tickCurrent < tickLower; // price of A in B is below the range
  return orcaBelow !== flipped ? "below-range" : "above-range";
}

/** Raw integer amount to a real number of tokens (display and USD maths only; exact raw values are returned alongside). */
export const rawToReal = (raw: bigint, decimals: number): number => Number(raw) / 10 ** decimals;

/** Orca price (B per A, decimal adjusted) at a tick. */
export const orcaPriceAtTick = (tick: number, decA: number, decB: number) => 1.0001 ** tick * 10 ** (decA - decB);

export type Oriented = { P: number; lo: number; hi: number };
/** Current price and range in the presentation orientation. `pOrca` is the current Orca price (B per A). */
export function orient(flipped: boolean, pOrca: number, tickLower: number, tickUpper: number, decA: number, decB: number): Oriented {
  const pl = orcaPriceAtTick(tickLower, decA, decB);
  const pu = orcaPriceAtTick(tickUpper, decA, decB);
  return flipped ? { P: 1 / pOrca, lo: 1 / pu, hi: 1 / pl } : { P: pOrca, lo: pl, hi: pu };
}

/** Real-unit liquidity such that composition() returns token amounts in real units (same convention as the board). */
export const liquidityToReal = (liquidityRaw: bigint, decA: number, decB: number) => Number(liquidityRaw) / 10 ** ((decA + decB) / 2);

export type WhatIfRow = {
  shockPct: number;
  price: number | null;
  /** Position value at the shocked price, in quote-token units. */
  valueQuote: number | null;
  valueUsd: number | null;
  /** Position value at the shocked price vs position value now. */
  changePct: number | null;
  /** Position value vs simply keeping the token amounts held now (base_now * P' + quote_now): the concentrated-liquidity penalty (or gain) at that price. */
  vsHoldingNowPct: number | null;
  state: PositionState;
};

/**
 * Stress what-if: value of THIS position (fixed liquidity, fixed range) if the price moved by each shock, using composition().
 * It needs no entry cost basis. It does NOT say how much the position gained or lost since it was opened (that is not on-chain).
 */
export function whatIf(ell: number, P: number, lo: number, hi: number, quoteUsd: number | null, shocks: readonly number[] = SHOCKS_PCT): WhatIfRow[] {
  const now = composition(ell, P, lo, hi);
  return shocks.map((s) => {
    const P2 = P * (1 + s / 100);
    const c = composition(ell, P2, lo, hi);
    const hold = now.base * P2 + now.quote;
    return {
      shockPct: s,
      price: fin(P2),
      valueQuote: fin(c.value),
      valueUsd: quoteUsd !== null && fin(c.value) !== null ? fin(c.value * quoteUsd) : null,
      changePct: now.value > 0 ? fin((c.value / now.value - 1) * 100) : null,
      vsHoldingNowPct: hold > 0 ? fin((c.value / hold - 1) * 100) : null,
      state: c.state,
    };
  });
}

export type ModelInputs = {
  P: number;
  sigma: number;
  Lfee: number;
  Lactive: number;
  feeRate: number;
  protocolFeeRate: number;
  volumeQuotePerYear: number;
  quoteUsd: number;
  asOf: string;
  volume24hUsd: number;
};

export type ModelEstimate =
  | {
      status: "modeled";
      label: "MODEL ESTIMATE";
      inRange: boolean;
      feeApr: number | null;
      lvrDrag: number | null;
      netApr: number | null;
      sigma: number | null;
      lEff: number | null;
      asOf: string;
      note: string;
    }
  | { status: "n/a"; label: "MODEL ESTIMATE"; reason: string }
  | { status: "not-modeled"; reason: string };

export const NOT_CURATED = "not modeled: pool not in the curated list";

/** Modeled fee APR, LVR drag and net yield for one position's range, from the same inputs and the same yieldModel the board uses. */
export function modelForRange(m: ModelInputs, P: number, lo: number, hi: number, liquidityRaw: bigint): ModelEstimate {
  if (liquidityRaw === 0n) return { status: "n/a", label: "MODEL ESTIMATE", reason: "n/a: the position holds no liquidity" };
  if (!Number.isFinite(m.sigma)) return { status: "n/a", label: "MODEL ESTIMATE", reason: "n/a: not enough candle data to estimate volatility (sigma)" };
  if (!Number.isFinite(m.Lfee)) return { status: "n/a", label: "MODEL ESTIMATE", reason: "n/a: not enough on-chain liquidity data for the effective liquidity (L_eff)" };
  const inp: YieldInputs = { P, Pa: lo, Pb: hi, Lactive: m.Lactive, Lfee: m.Lfee, sigma: m.sigma, feeRate: m.feeRate, protocolFeeRate: m.protocolFeeRate, volumeQuotePerYear: m.volumeQuotePerYear };
  const y = yieldModel(inp);
  const ok = fin(y.feeApr) !== null && fin(y.lvrDrag) !== null && fin(y.netApr) !== null;
  if (!ok) return { status: "n/a", label: "MODEL ESTIMATE", reason: "n/a: the model returned a non-finite value for this range (missing volume or liquidity input)" };
  return {
    status: "modeled",
    label: "MODEL ESTIMATE",
    inRange: y.inRange,
    feeApr: fin(y.feeApr),
    lvrDrag: fin(y.lvrDrag),
    netApr: fin(y.netApr),
    sigma: fin(m.sigma),
    lEff: fin(m.Lfee),
    asOf: m.asOf,
    note: "Per unit of position value, while in range (0 fees and 0 LVR when out of range). Zero drift, constant sigma, constant L_eff. Not a forecast.",
  };
}

/** Positions with liquidity first (largest raw liquidity first), then empty ones; the cap keeps the first `cap`. Stable and deterministic. */
export function capPositions<T extends { liquidity: bigint; address: string }>(items: T[], cap = MAX_POSITIONS): { shown: T[]; total: number; truncated: boolean } {
  const sorted = [...items].sort((a, b) => (a.liquidity === b.liquidity ? (a.address < b.address ? -1 : 1) : a.liquidity > b.liquidity ? -1 : 1));
  return { shown: sorted.slice(0, cap), total: items.length, truncated: items.length > cap };
}

/** Small bounded TTL cache with in-flight de-duplication. Per owner, so unlike cache.ts it must not grow without bound. Failures are not cached. */
export class BoundedTtlCache<T> {
  private store = new Map<string, { at: number; value: T }>();
  private inflight = new Map<string, Promise<T>>();
  constructor(
    private ttlMs: number,
    private max: number,
    private now: () => number = Date.now,
  ) {}
  get size() {
    return this.store.size;
  }
  async get(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.store.get(key);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.value;
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const p = load()
      .then((value) => {
        this.store.delete(key);
        this.store.set(key, { at: this.now(), value });
        while (this.store.size > this.max) this.store.delete(this.store.keys().next().value as string); // oldest first
        return value;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
  clear() {
    this.store.clear();
    this.inflight.clear();
  }
}

export type TokenInfo = { mint: string; symbol: string; decimals: number };
export type Amount = { raw: string; amount: number | null };

export type PositionRow = {
  positionMint: string; // for a bundled position this is the bundle mint
  positionAddress: string;
  pool: string;
  poolName: string | null;
  curated: boolean;
  bundled: boolean;
  tokenProgram: string | null;
  closeSupported: boolean;
  closeUnsupportedReason: string | null;
  orientation: string;
  /** Orca token A is the quote token (curated pools listed the other way round). Amounts from the SDK come in Orca A/B order. */
  flipped: boolean;
  base: TokenInfo;
  quote: TokenInfo;
  tickLower: number;
  tickUpper: number;
  tickCurrent: number;
  tickSpacing: number;
  price: number | null; // current, quote per base
  range: { lo: number | null; hi: number | null };
  state: PositionState | "unknown";
  liquidityRaw: string;
  amounts: { base: Amount; quote: Amount; source: string };
  valueQuote: number | null;
  valueUsd: number | null;
  valueUsdNote: string;
  fees: {
    base: Amount;
    quote: Amount;
    usd: number | null;
    recordedOwed: { base: Amount; quote: Amount };
    pendingIncluded: boolean;
    note: string;
  };
  model: ModelEstimate;
  whatIf: { basis: string; rows: WhatIfRow[] | null; reason: string | null };
  warnings: string[];
};

export type PositionsResponse = {
  owner: string;
  fetchedAt: string;
  cap: number;
  total: number;
  shown: number;
  truncated: boolean;
  truncationNote: string | null;
  positions: PositionRow[];
  notes: string[];
  source: string;
};

export const WHATIF_BASIS = "Stress what-if, not performance: value of this position (same liquidity, same range) if the price moved by the shock, from the on-chain liquidity formula, compared with the amounts held now. The entry cost basis is not on-chain, so gain or loss since opening cannot be computed.";

export const RESPONSE_NOTES = [
  "Amounts are the position's token amounts at the pool's current on-chain price (Orca SDK decreaseLiquidityQuote, no slippage).",
  "Uncollected fees = fee_owed recorded on the position plus fees accrued since its last update (Orca SDK collectFeesQuote on the position, pool and tick accounts). Token-2022 transfer fees and liquidity-mining rewards are not included.",
  "USD values use the quote-token USD price and pool price from the same cached CoinGecko-backed snapshot as the board; they exist only for curated pools.",
  "Modeled yield is a [MODEL ESTIMATE] for this position's range from the board's sigma, effective liquidity and fee inputs; it is not measured and not a forecast.",
];
