// Effective fee of a pool for the yield model.
//  * Static pools: the base fee from the Whirlpool account (MEASURED).
//  * Adaptive-fee pools (fee_tier_index_seed != tick_spacing): the account's feeRate is only the BASE fee; the fee actually charged is base + an adaptive
//    component that grows with recent volatility. Fallback chain for the fee used by the model (f_eff):
//      1. on-chain: base fee x (realized fee per L / modeled fee per L) over the trailing fee-growth window, when that window is >= 6h,
//      2. Orca public API: 24h fees / 24h volume (cached 10 min, 5 s timeout, fail soft),
//      3. the base fee, flagged: fee APR is then a lower bound.
//    The multiplier of 1 and 2 is clamped to [1, 6] and the clamp is reported.
import { gstate } from "./gstate";
import { FEE_MULT_MAX, FEE_MULT_MIN, type FeeCheck } from "./feeGrowth";

export const ORCA_API = "https://api.orca.so/v2/solana/pools";
export const ORCA_TTL_MS = 10 * 60_000;
export const ORCA_FAIL_TTL_MS = 60_000;
export const ORCA_TIMEOUT_MS = 5_000;
export const ORCA_SOURCE_LABEL = "Orca public API, 24h fees/volume";
export const LOWER_BOUND_LABEL = "adaptive pool: effective fee unavailable, fee APR is a lower bound";

export type OrcaStats = {
  address: string;
  fetchedAt: string;
  adaptiveFeeEnabled: boolean | null;
  fees24h: number;
  volume24h: number;
  effective24h: number | null; // fraction: fees / volume
  effective7d: number | null;
};

const num = (x: unknown) => {
  const n = typeof x === "string" ? Number(x) : (x as number);
  return typeof n === "number" && Number.isFinite(n) ? n : NaN;
};
const ratio = (fees: unknown, volume: unknown) => {
  const f = num(fees);
  const v = num(volume);
  return v > 0 && f >= 0 ? f / v : null;
};

/** Parse the Orca pool JSON (data.stats['24h'|'7d'].fees / .volume, data.adaptiveFeeEnabled). Returns null for an unusable body. */
export function parseOrcaStats(address: string, body: unknown, nowIso = new Date().toISOString()): OrcaStats | null {
  const d = (body as { data?: Record<string, unknown> } | null)?.data;
  if (!d || typeof d !== "object") return null;
  const st = d.stats as Record<string, { fees?: unknown; volume?: unknown }> | undefined;
  const h24 = st?.["24h"];
  const d7 = st?.["7d"];
  if (!h24) return null;
  return {
    address,
    fetchedAt: nowIso,
    adaptiveFeeEnabled: typeof d.adaptiveFeeEnabled === "boolean" ? d.adaptiveFeeEnabled : null,
    fees24h: num(h24.fees),
    volume24h: num(h24.volume),
    effective24h: ratio(h24.fees, h24.volume),
    effective7d: d7 ? ratio(d7.fees, d7.volume) : null,
  };
}

type OrcaEntry = { at: number; ttl: number; value: OrcaStats | null; error: string | null };
const orcaCache = () => gstate("orcaStats", () => ({ store: new Map<string, OrcaEntry>(), inflight: new Map<string, Promise<OrcaStats | null>>() }));

/** Orca public stats for one pool. Never throws: null on any failure (and the failure is cached for 60 s so a down API is not hammered). */
export function fetchOrcaStats(address: string): Promise<OrcaStats | null> {
  const { store, inflight } = orcaCache();
  const hit = store.get(address);
  if (hit && Date.now() - hit.at < hit.ttl) return Promise.resolve(hit.value);
  const pending = inflight.get(address);
  if (pending) return pending;
  const p = (async () => {
    try {
      const res = await fetch(`${ORCA_API}/${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(ORCA_TIMEOUT_MS), cache: "no-store", headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const v = parseOrcaStats(address, await res.json());
      if (!v) throw new Error("unexpected response shape");
      store.set(address, { at: Date.now(), ttl: ORCA_TTL_MS, value: v, error: null });
      return v;
    } catch (e) {
      store.set(address, { at: Date.now(), ttl: ORCA_FAIL_TTL_MS, value: null, error: (e as Error).message });
      return null;
    } finally {
      inflight.delete(address);
    }
  })();
  inflight.set(address, p);
  return p;
}
export const orcaStatsError = (address: string) => orcaCache().store.get(address)?.error ?? null;

export type FeeSource = "static" | "onchain-window" | "orca-24h" | "base-lower-bound";
export type FeeEffective = {
  adaptive: boolean;
  baseFeeRate: number; // fraction (0.0002 = 2 bp)
  effectiveFeeRate: number; // fraction used by the model (f_eff)
  multiplier: number; // f_eff / base, after the clamp
  rawMultiplier: number | null; // before the clamp (null when the source does not produce one)
  clamp: "low" | "high" | null;
  source: FeeSource;
  sourceLabel: string;
  lowerBound: boolean; // adaptive pool whose effective fee could not be determined: fee APR is a lower bound
  windowMin: number | null; // on-chain window length when source is "onchain-window"
  orca24h: number | null; // Orca public 24h effective fee, fraction (shown as a cross-check whenever available)
  note: string | null;
};

const clampMult = (m: number): { m: number; clamp: "low" | "high" | null } => (m < FEE_MULT_MIN ? { m: FEE_MULT_MIN, clamp: "low" } : m > FEE_MULT_MAX ? { m: FEE_MULT_MAX, clamp: "high" } : { m, clamp: null });

export function resolveEffectiveFee(i: { adaptive: boolean; baseFeeRate: number; check: FeeCheck | null; orca: OrcaStats | null }): FeeEffective {
  const base = i.baseFeeRate;
  const orca24h = i.orca?.effective24h ?? null;
  const mk = (p: Partial<FeeEffective> & Pick<FeeEffective, "source" | "sourceLabel">): FeeEffective => ({
    adaptive: i.adaptive,
    baseFeeRate: base,
    effectiveFeeRate: base,
    multiplier: 1,
    rawMultiplier: null,
    clamp: null,
    lowerBound: false,
    windowMin: null,
    orca24h,
    note: null,
    ...p,
  });
  if (!i.adaptive) return mk({ source: "static", sourceLabel: "static fee pool: base fee from the Whirlpool account (feeRate)" });
  const c = i.check;
  if (c && c.sufficient && c.ratio != null && Number.isFinite(c.ratio) && c.ratio > 0 && c.window) {
    const { m, clamp } = clampMult(c.ratio);
    const hrs = c.window.lengthSec / 3600;
    return mk({
      source: "onchain-window",
      sourceLabel: `on-chain fee growth, ${hrs.toFixed(1)}h window (base fee × realized ÷ modeled fee per L)`,
      effectiveFeeRate: base * m,
      multiplier: m,
      rawMultiplier: c.ratio,
      clamp,
      windowMin: c.window.lengthSec / 60,
      note: clamp ? `measured ratio ${c.ratio.toFixed(2)}× hit the [${FEE_MULT_MIN}, ${FEE_MULT_MAX}] clamp` : null,
    });
  }
  if (orca24h != null && orca24h > 0) {
    const raw = orca24h / base;
    const { m, clamp } = clampMult(raw);
    return mk({
      source: "orca-24h",
      sourceLabel: ORCA_SOURCE_LABEL,
      effectiveFeeRate: base * m,
      multiplier: m,
      rawMultiplier: raw,
      clamp,
      note: clamp ? `Orca 24h fees/volume = ${raw.toFixed(2)}× the base fee, outside [${FEE_MULT_MIN}, ${FEE_MULT_MAX}]` : null,
    });
  }
  return mk({ source: "base-lower-bound", sourceLabel: LOWER_BOUND_LABEL, lowerBound: true, note: c && !c.sufficient ? (c.reason ?? null) : null });
}
