// Logic of the model routes (/api/pools, /api/pools/[address], /api/plan), kept out of the route files so tests can inject the loaders
// (same pattern as positionsApi.ts). The routes only pass the request through.
import { buildPlan as realBuildPlan, buildSnapshot as realBuildSnapshot, DEFAULT_HORIZON_DAYS, getCore as realGetCore, planInputs, planRowsAtSize, type Snapshot } from "./board";
import { cached, cachedVersioned } from "./cache";
import { TTL } from "./config";
import { getBoard, sizeBoard } from "./boardData";
import { handle, json, poolOr404 } from "./http";
import { yieldModel } from "./lvr";
import { parseDeposit, parseSize, planKey, quantizeHorizon, quantizeRange, snapKey } from "./params";
import { rateLimited } from "./ratelimit";
import { sizedYield, sizeTable } from "./sizing";

type Req = { headers: Headers };

/** GET /api/pools?size=: the cached board with the yield for a deposit size. A bad size is a 400 and nothing is loaded. */
export async function boardResponse(q: URLSearchParams, load: typeof getBoard = getBoard) {
  try {
    const size = parseSize(q.get("size"));
    return json(sizeBoard(await load(), size), { cacheSeconds: 30 });
  } catch (e) {
    return handle(e);
  }
}

export type PoolDeps = { getCore: typeof realGetCore; buildSnapshot: typeof realBuildSnapshot };
const realPoolDeps: PoolDeps = { getCore: realGetCore, buildSnapshot: realBuildSnapshot };

/**
 * GET /api/pools/[address]. ?lo=&hi=&horizon= ask for a custom range/horizon: those are rate limited (shared limiter) and quantized (lo/hi to 4 significant
 * digits, horizon to whole days 1..30) BEFORE the cache key is built, so arbitrary values cannot bust the cache or force fresh Monte Carlo runs.
 * The default view (no lo/hi, default horizon) comes from the shared core and does not touch the limiter.
 */
export async function poolResponse(req: Req, address: string, q: URLSearchParams, deps: PoolDeps = realPoolDeps) {
  try {
    const cfg = poolOr404(address);
    const horizonRaw = q.get("horizon");
    const horizonDays = horizonRaw ? quantizeHorizon(horizonRaw) : DEFAULT_HORIZON_DAYS;
    const lo = q.get("lo");
    const hi = q.get("hi");
    const range = lo !== null || hi !== null ? quantizeRange(lo, hi) : undefined;
    if (range || horizonDays !== DEFAULT_HORIZON_DAYS) {
      const limited = rateLimited(req);
      if (limited) return limited;
    }
    const key = snapKey(address, range, horizonDays);
    // Same shared core as the board (pool stats, candles, L_now, L_eff, slot). The snapshot is only reused while that core is the current one.
    const core = await deps.getCore(cfg);
    const snap: Snapshot = await cachedVersioned(key, TTL.core, core.asOf, () => deps.buildSnapshot(cfg, { range, horizonDays, full: true }));
    return json(snap, { cacheSeconds: 30 });
  } catch (e) {
    return handle(e);
  }
}

/**
 * POST /api/plan { address, lo, hi, horizonDays?, depositUsd? }. Rate limited (every plan request carries a custom range and each distinct one costs a Monte
 * Carlo run); lo/hi/horizonDays quantized before the cache key; depositUsd (1..10,000,000) sizes the position and is applied on top of the cached part.
 */
export async function planResponse(req: Req, raw: unknown, build: typeof realBuildPlan = realBuildPlan) {
  const limited = rateLimited(req);
  if (limited) return limited;
  try {
    const b = raw as Record<string, unknown> | null;
    if (!b || typeof b !== "object") return json({ error: "Body must be a JSON object" }, { status: 400 });
    const cfg = poolOr404(String(b.address));
    const range = quantizeRange(b.lo, b.hi);
    const horizonDays = b.horizonDays === undefined ? DEFAULT_HORIZON_DAYS : quantizeHorizon(b.horizonDays, "horizonDays");
    const depositUsd = parseDeposit(b.depositUsd);
    const out = await cached(planKey(cfg.address, range, horizonDays), TTL.live, () => build(cfg, range, horizonDays));
    const rows = depositUsd !== undefined ? planRowsAtSize(out.snapshot, out.rows, horizonDays, depositUsd) : out.rows;
    const inputs = planInputs(out.snapshot);
    return json(
      {
        asOf: new Date().toISOString(),
        label: "MODEL ESTIMATE",
        range: out.snapshot.model.range,
        horizonDays,
        depositUsd: depositUsd ?? null,
        quantized: { lo: range.lo, hi: range.hi, horizonDays, note: "lo/hi rounded to 4 significant digits, horizonDays to whole days (1..30)" },
        baselineYield: yieldModel(inputs, depositUsd),
        sized: depositUsd !== undefined ? sizedYield(inputs, depositUsd, out.snapshot.measured.tvlUsd) : null,
        sizeTable: sizeTable(out.snapshot),
        rows,
      },
      { cacheSeconds: 0 },
    );
  } catch (e) {
    return handle(e);
  }
}
