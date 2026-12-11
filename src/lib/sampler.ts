// Fee-growth sampler: ONE getMultipleAccounts for every curated pool account, decoded and appended to the state store.
// Used by the 60 s background loop (background.ts) and, for single pools, by the core read in board.ts.
import { decodeWhirlpool, getMultipleAccounts, type WhirlpoolState } from "./orca";
import { WHIRLPOOL_PROGRAM_ID } from "./config";
import { POOLS } from "./pools";
import { gstate } from "./gstate";
import { redact } from "./redact";
import { defaultStore, recordSample } from "./stateStore";
import type { FgSample } from "./feeGrowth";

/** The persisted reading for a decoded pool account. Returns null when the state lacks fee-growth fields (e.g. a stub). */
export function sampleFromWhirlpool(wp: Pick<WhirlpoolState, "feeGrowthGlobalA" | "feeGrowthGlobalB" | "liquidityRaw" | "sqrtPriceX64" | "slot">, tMs: number): FgSample | null {
  if (typeof wp.feeGrowthGlobalA !== "bigint" || typeof wp.feeGrowthGlobalB !== "bigint" || typeof wp.liquidityRaw !== "bigint" || typeof wp.sqrtPriceX64 !== "bigint") return null;
  return { t: tMs, slot: wp.slot, fa: wp.feeGrowthGlobalA.toString(), fb: wp.feeGrowthGlobalB.toString(), L: wp.liquidityRaw.toString(), sp: wp.sqrtPriceX64.toString() };
}

/** Record the fee-growth reading of a curated pool that was just read (never throws). */
export function recordFromWhirlpool(address: string, wp: Parameters<typeof sampleFromWhirlpool>[0], tMs = Date.now()): boolean {
  try {
    const s = sampleFromWhirlpool(wp, tMs);
    return s ? recordSample(address, s) : false;
  } catch {
    return false;
  }
}

export type SamplerStatus = { lastAttemptAt: number | null; lastSuccessAt: number | null; lastError: string | null; lastSlot: number | null; runs: number; failures: number; consecutiveFailures: number };
export const samplerStatus = () => gstate<SamplerStatus>("samplerStatus", () => ({ lastAttemptAt: null, lastSuccessAt: null, lastError: null, lastSlot: null, runs: 0, failures: 0, consecutiveFailures: 0 }));

/** One sampler pass. Never throws; the outcome is recorded in samplerStatus(). */
export async function sampleOnce(): Promise<{ ok: boolean; stored: number; slot: number | null; error: string | null }> {
  const st = samplerStatus();
  st.lastAttemptAt = Date.now();
  st.runs++;
  try {
    const res = await getMultipleAccounts(POOLS.map((p) => p.address));
    const tMs = Date.now();
    let stored = 0;
    res.accounts.forEach((a, i) => {
      if (!a || a.owner !== WHIRLPOOL_PROGRAM_ID) return;
      const cfg = POOLS[i];
      const decA = cfg.flipped ? cfg.quote.decimals : cfg.base.decimals;
      const decB = cfg.flipped ? cfg.base.decimals : cfg.quote.decimals;
      if (recordFromWhirlpool(cfg.address, decodeWhirlpool(cfg.address, a.data, decA, decB, res.slot), tMs)) stored++;
    });
    st.lastSuccessAt = tMs;
    st.lastSlot = res.slot;
    st.lastError = null;
    st.consecutiveFailures = 0;
    return { ok: true, stored, slot: res.slot, error: null };
  } catch (e) {
    const msg = redact((e as Error).message);
    st.lastError = msg;
    st.failures++;
    st.consecutiveFailures++;
    return { ok: false, stored: 0, slot: null, error: msg };
  }
}

export const sampleCounts = () => Object.fromEntries(POOLS.map((p) => [p.address, defaultStore().count(p.address)]));
