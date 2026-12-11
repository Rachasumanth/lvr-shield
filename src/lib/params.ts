// Request-parameter handling for the model routes (server side): validation and quantization.
// Quantizing BEFORE the cache key is built means arbitrary lo/hi/horizon values cannot create an unbounded number of cache entries, and
// cannot force a fresh Monte Carlo run per request: every value in the same quantum shares one cached result.
import { BadRequest, num } from "./http";
import { DEFAULT_SIZE_USD, DEPOSIT_MAX_USD, DEPOSIT_MIN_USD, SIZE_OPTIONS } from "./sizing";

export const PRICE_SIG_DIGITS = 4; // lo / hi are rounded to this many significant digits
export const HORIZON_MIN_DAYS = 1;
export const HORIZON_MAX_DAYS = 30;
/** Monte Carlo budget for one snapshot/plan: paths x 15-minute steps. Default 7-day horizon keeps the full 600 paths; a 30-day horizon gets fewer. */
export const MC_PATH_STEP_BUDGET = 600_000;
export const MC_MAX_PATHS = 600;
export const MC_MIN_PATHS = 200;

export const quantizePrice = (x: number) => Number(x.toPrecision(PRICE_SIG_DIGITS));
/** Whole days in [1, 30]. Throws BadRequest outside the range (after rounding to the nearest day). */
export function quantizeHorizon(x: unknown, name = "horizon"): number {
  const d = Math.round(num(x, name));
  if (d < HORIZON_MIN_DAYS || d > HORIZON_MAX_DAYS) throw new BadRequest(`${name} must be a whole number of days between ${HORIZON_MIN_DAYS} and ${HORIZON_MAX_DAYS}`);
  return d;
}
/** Monte Carlo paths for a horizon: capped so that paths x steps stays within MC_PATH_STEP_BUDGET (600 paths up to a 10-day horizon). */
export const mcPaths = (horizonDays: number) => Math.max(MC_MIN_PATHS, Math.min(MC_MAX_PATHS, Math.floor(MC_PATH_STEP_BUDGET / Math.max(1, horizonDays * 96))));

/** Quantized, validated range. Throws BadRequest when hi <= lo (before or after quantization). */
export function quantizeRange(lo: unknown, hi: unknown): { lo: number; hi: number } {
  const l = quantizePrice(num(lo, "lo", { min: 0 }));
  const h = quantizePrice(num(hi, "hi", { min: 0 }));
  if (!(l > 0)) throw new BadRequest("lo must be greater than 0");
  if (!(h > l)) throw new BadRequest("hi must be greater than lo (after rounding to 4 significant digits)");
  return { lo: l, hi: h };
}

/** Cache keys: built from quantized values only. */
export const planKey = (address: string, r: { lo: number; hi: number }, horizonDays: number) => `plan:${address}:${r.lo}:${r.hi}:${horizonDays}`;
export const snapKey = (address: string, r: { lo: number; hi: number } | undefined, horizonDays: number) => `snap:${address}:${r ? `${r.lo}-${r.hi}` : "default"}:${horizonDays}`;

/** `?size=` on the board: one of SIZE_OPTIONS (default 5000 when absent). Anything else, including an empty value, is a 400. */
export function parseSize(raw: string | null): number {
  if (raw === null) return DEFAULT_SIZE_USD;
  const n = Number(raw);
  if (raw.trim() === "" || !(SIZE_OPTIONS as readonly number[]).includes(n)) throw new BadRequest(`size must be one of ${SIZE_OPTIONS.join(", ")} (USD)`);
  return n;
}

/** depositUsd for /api/plan: a number in [1, 10,000,000]; undefined = infinitesimal (backwards compatible). */
export function parseDeposit(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  return num(v, "depositUsd", { min: DEPOSIT_MIN_USD, max: DEPOSIT_MAX_USD });
}
