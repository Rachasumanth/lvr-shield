// Background work, started once per server process from src/instrumentation.ts:
//  (a) every 60 s: ONE getMultipleAccounts for all curated pool accounts -> fee-growth samples in the state store (sampler.ts);
//  (b) every PREWARM_MIN minutes: rebuild the board snapshot so visitors are served a warm one (boardData.ts is stale-while-revalidate).
// Enabled when NODE_ENV=production or LVR_BACKGROUND=1. Timers are unref'd and nothing here throws.
import { bgConfig, refreshBoard } from "./boardData";
import { gstate } from "./gstate";
import { sampleOnce } from "./sampler";

export const SAMPLER_INTERVAL_MS = 60_000;
/**
 * Pre-warm interval, minutes (allowed 5..15). Chosen from the measured CoinGecko cost of one board build (see the report / README note):
 * credits per month = builds per month x credits per build, and the Analyst plan has 500,000 credits per month, of which we want to stay well under ~150,000.
 * Override with LVR_PREWARM_MIN (clamped to 5..15).
 */
export const DEFAULT_PREWARM_MIN = 15;
export const prewarmMinutes = (env: Record<string, string | undefined> = process.env): number => {
  const v = Number(env.LVR_PREWARM_MIN);
  return Number.isFinite(v) && v > 0 ? Math.min(15, Math.max(5, v)) : DEFAULT_PREWARM_MIN;
};

export const backgroundEnabled = (env: Record<string, string | undefined> = process.env) => env.NODE_ENV === "production" || env.LVR_BACKGROUND === "1";

type Started = { started: boolean; timers: ReturnType<typeof setInterval>[]; startedAt: number | null };
export const backgroundState = () => gstate<Started>("bgStarted", () => ({ started: false, timers: [], startedAt: null }));

let samplerBusy = false;
async function samplerTick() {
  if (samplerBusy) return;
  samplerBusy = true;
  try {
    await sampleOnce();
  } catch {
    /* sampleOnce records its own failures */
  } finally {
    samplerBusy = false;
  }
}

/** Start the loops once per process (a globalThis flag guards HMR and several module instances). Returns whether this call started them. */
export function startBackground(env: Record<string, string | undefined> = process.env): boolean {
  const bs = backgroundState();
  if (bs.started || !backgroundEnabled(env)) return false;
  bs.started = true;
  bs.startedAt = Date.now();
  const intervalMs = prewarmMinutes(env) * 60_000;
  const cfg = bgConfig();
  cfg.active = true;
  cfg.intervalMs = intervalMs;
  const tick = () => {
    refreshBoard().catch(() => undefined); // the failure is recorded in the board state and reported by /api/health
  };
  const unref = <T extends ReturnType<typeof setTimeout>>(t: T): T => {
    (t as { unref?: () => void }).unref?.();
    return t;
  };
  unref(setTimeout(() => void samplerTick(), 1_000));
  unref(setTimeout(tick, 3_000)); // first board build right away so the first visitor finds it warm
  bs.timers.push(unref(setInterval(() => void samplerTick(), SAMPLER_INTERVAL_MS)));
  bs.timers.push(unref(setInterval(tick, intervalMs)));
  console.log(`[lvr-shield] background started: fee-growth sampler every ${SAMPLER_INTERVAL_MS / 1000}s, board pre-warm every ${intervalMs / 60_000} min`);
  return true;
}
