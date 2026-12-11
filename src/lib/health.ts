// /api/health: configuration, background loops, fee-growth samples, board refresh and upstream status. 503 when the CoinGecko key is missing or the board refresh keeps failing.
import { backgroundState, prewarmMinutes } from "./background";
import { boardStatus, bgConfig, refreshInfo } from "./boardData";
import { config } from "./config";
import { gstate } from "./gstate";
import { json } from "./http";
import { POOLS, POOLS_GENERATED_AT } from "./pools";
import { redact } from "./redact";
import { defaultStore } from "./stateStore";
import { samplerStatus } from "./sampler";

const FAIL_LIMIT = 3; // consecutive failed board refreshes that turn the health check red
const PING_TTL_MS = 60_000;

type PingResult = { at: number; ok: boolean; status: number | null; error: string | null };
const pingBox = () => gstate<{ v: PingResult | null }>("cgPingBox", () => ({ v: null }));

/** Optional live probe (?deep=1): CoinGecko GET /ping, at most once a minute. */
async function deepPing() {
  const box = pingBox();
  if (box.v && Date.now() - box.v.at < PING_TTL_MS) return box.v;
  let v: PingResult;
  try {
    const r = await fetch(`${config.coingeckoBase}/ping`, { headers: { "x-cg-pro-api-key": config.coingeckoKey, accept: "application/json" }, signal: AbortSignal.timeout(5000), cache: "no-store" });
    v = { at: Date.now(), ok: r.ok, status: r.status, error: r.ok ? null : `HTTP ${r.status}` };
  } catch (e) {
    v = { at: Date.now(), ok: false, status: null, error: redact((e as Error).message) };
  }
  box.v = v;
  return v;
}

const ageSec = (t: number | null) => (t == null ? null : Math.round((Date.now() - t) / 1000));

export async function healthResponse(req: Request) {
  const deep = new URL(req.url).searchParams.get("deep") === "1";
  const keyConfigured = !!config.coingeckoKey;
  const board = boardStatus();
  const sampler = samplerStatus();
  const bg = bgConfig();
  const store = defaultStore();
  const perPool: Record<string, number> = {};
  let oldest: number | null = null;
  for (const p of POOLS) {
    perPool[p.name] = store.count(p.address);
    const fl = store.firstLast(p.address);
    if (fl && (oldest === null || fl.first < oldest)) oldest = fl.first;
  }
  const reasons: string[] = [];
  const warnings: string[] = [];
  if (!keyConfigured) reasons.push("CoinGecko API key is not configured (COINGECKO_API_KEY)");
  if (board.consecutiveFailures >= FAIL_LIMIT) reasons.push(`board refresh failed ${board.consecutiveFailures} times in a row: ${board.lastError ?? "unknown error"}`);
  if (bg.active && board.hasBody && board.lastSuccessAt != null && Date.now() - board.lastSuccessAt > 3 * bg.intervalMs) warnings.push("board snapshot is older than three pre-warm intervals");
  if (bg.active && (sampler.lastSuccessAt == null ? Date.now() - (backgroundState().startedAt ?? Date.now()) > 5 * 60_000 : Date.now() - sampler.lastSuccessAt > 5 * 60_000)) warnings.push("fee-growth sampler has not succeeded in 5 minutes" + (sampler.lastError ? `: ${sampler.lastError}` : ""));
  // Data quality is information, never a 503 reason: a pool with a bad flag is still served (flagged, ranked last by net yield).
  const dq = board.dataQuality;
  if (dq && dq.withBad > 0) warnings.push(`${dq.withBad} pool(s) have bad data-quality flags: ${dq.byPool.filter((p) => p.worst === "bad").map((p) => `${p.name} (${p.flags.join(", ")})`).join("; ")}`);
  if (store.dir === null) warnings.push("no writable state directory: fee-growth samples are kept in memory only");
  if (store.lastError) warnings.push(`state store I/O error: ${redact(store.lastError)}`);
  const probe = deep && keyConfigured ? await deepPing() : null;
  if (probe && !probe.ok) warnings.push(`CoinGecko /ping failed: ${probe.error}`);
  const ok = reasons.length === 0;
  return json(
    {
      ok,
      reasons,
      warnings,
      pools: POOLS.length,
      poolsVerifiedAt: POOLS_GENERATED_AT,
      coingeckoKeyConfigured: keyConfigured,
      rpcConfigured: !!process.env.SOLANA_RPC_URL,
      background: { enabled: bg.active, started: backgroundState().started, prewarmMinutes: bg.active ? bg.intervalMs / 60_000 : null, configuredPrewarmMinutes: prewarmMinutes() },
      sampler: { lastSuccessAgeSec: ageSec(sampler.lastSuccessAt), lastAttemptAgeSec: ageSec(sampler.lastAttemptAt), lastSlot: sampler.lastSlot, runs: sampler.runs, failures: sampler.failures, consecutiveFailures: sampler.consecutiveFailures, lastError: sampler.lastError },
      samples: { perPool, oldestAgeMin: oldest == null ? null : Math.round((Date.now() - oldest) / 60_000), stateDirSource: store.dir ? "configured" : "memory-only" },
      dataQuality: dq ? { basis: "last board snapshot", pools: dq.pools, withBad: dq.withBad, withWarn: dq.withWarn, clean: dq.clean, byPool: dq.byPool } : null,
      board: { hasSnapshot: board.hasBody, lastRefreshAgeSec: ageSec(board.lastSuccessAt), lastAttemptAgeSec: ageSec(board.lastAttemptAt), consecutiveFailures: board.consecutiveFailures, lastError: board.lastError, lastBuildMs: board.lastBuildMs, poolsOk: board.poolsOk, poolsFailed: board.poolsFailed, refreshes: board.refreshes, info: refreshInfo() },
      upstream: {
        coingecko: probe ? { probe: "GET /ping", ok: probe.ok, status: probe.status, error: probe.error, ageSec: ageSec(probe.at) } : { probe: "last board refresh (add ?deep=1 for a live /ping)", ok: board.hasBody ? board.consecutiveFailures === 0 : null, lastError: board.lastError },
        rpc: { probe: "last sampler run", ok: sampler.lastAttemptAt == null ? null : sampler.consecutiveFailures === 0, lastError: sampler.lastError },
      },
    },
    { status: ok ? 200 : 503 },
  );
}
