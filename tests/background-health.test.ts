import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resetState = () => {
  (globalThis as unknown as { __lvrState?: unknown }).__lvrState = undefined;
};

describe("background loops", () => {
  beforeEach(() => {
    vi.resetModules();
    resetState();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("../src/lib/sampler");
    vi.doUnmock("../src/lib/boardData");
  });

  it("pre-warm interval is clamped to 5..15 minutes", async () => {
    const { prewarmMinutes, DEFAULT_PREWARM_MIN } = await import("../src/lib/background");
    expect(prewarmMinutes({})).toBe(DEFAULT_PREWARM_MIN);
    expect(prewarmMinutes({ LVR_PREWARM_MIN: "2" })).toBe(5);
    expect(prewarmMinutes({ LVR_PREWARM_MIN: "99" })).toBe(15);
    expect(prewarmMinutes({ LVR_PREWARM_MIN: "10" })).toBe(10);
    expect(prewarmMinutes({ LVR_PREWARM_MIN: "abc" })).toBe(DEFAULT_PREWARM_MIN);
  });

  it("starts only in production or with LVR_BACKGROUND=1, only once, with unref'd timers", async () => {
    const sampleOnce = vi.fn(async () => ({ ok: true, stored: 15, slot: 1, error: null }));
    const refreshBoard = vi.fn(async () => ({}));
    vi.doMock("../src/lib/sampler", () => ({ sampleOnce }));
    const real = await vi.importActual<typeof import("../src/lib/boardData")>("../src/lib/boardData");
    vi.doMock("../src/lib/boardData", () => ({ ...real, refreshBoard }));
    const { startBackground, backgroundState, backgroundEnabled } = await import("../src/lib/background");
    expect(backgroundEnabled({ NODE_ENV: "development" })).toBe(false);
    expect(backgroundEnabled({ NODE_ENV: "production" })).toBe(true);
    expect(startBackground({ NODE_ENV: "development" })).toBe(false); // disabled
    expect(startBackground({ NODE_ENV: "development", LVR_BACKGROUND: "1", LVR_PREWARM_MIN: "10" })).toBe(true);
    expect(startBackground({ NODE_ENV: "development", LVR_BACKGROUND: "1" })).toBe(false); // double start guarded (HMR, second module copy)
    expect(backgroundState().timers).toHaveLength(2);
    for (const t of backgroundState().timers) expect((t as unknown as { hasRef: () => boolean }).hasRef()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000 + 1000);
    expect(sampleOnce.mock.calls.length).toBeGreaterThanOrEqual(2); // first run + the 60 s tick
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(refreshBoard.mock.calls.length).toBeGreaterThanOrEqual(2); // first build at ~3 s + the 10 min tick
    const cfg = real.bgConfig();
    expect(cfg.active).toBe(true);
    expect(cfg.intervalMs).toBe(10 * 60_000);
    backgroundState().timers.forEach((t) => clearInterval(t));
  });

  it("a failing sampler or refresh never throws out of the timers", async () => {
    vi.doMock("../src/lib/sampler", () => ({
      sampleOnce: async () => {
        throw new Error("rpc exploded");
      },
    }));
    const real = await vi.importActual<typeof import("../src/lib/boardData")>("../src/lib/boardData");
    vi.doMock("../src/lib/boardData", () => ({
      ...real,
      refreshBoard: async () => {
        throw new Error("cg exploded");
      },
    }));
    const { startBackground, backgroundState } = await import("../src/lib/background");
    startBackground({ LVR_BACKGROUND: "1" });
    await vi.advanceTimersByTimeAsync(20 * 60_000); // would surface as an unhandled rejection if anything escaped
    backgroundState().timers.forEach((t) => clearInterval(t));
  });
});

describe("/api/health", () => {
  const savedKey = process.env.COINGECKO_API_KEY;
  beforeEach(() => {
    vi.resetModules();
    resetState();
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.COINGECKO_API_KEY;
    else process.env.COINGECKO_API_KEY = savedKey;
  });

  it("is 503 with a reason when the CoinGecko key is missing, 200 when configured, and never echoes secrets", async () => {
    delete process.env.COINGECKO_API_KEY;
    const { healthResponse: GET } = await import("../src/lib/health");
    const res = await GET(new Request("http://x/api/health"));
    expect(res.status).toBe(503);
    const j = await res.json();
    expect(j.ok).toBe(false);
    expect(j.reasons.join(" ")).toMatch(/CoinGecko API key is not configured/);
    process.env.COINGECKO_API_KEY = "CG-SECRETKEY123";
    const ok = await GET(new Request("http://x/api/health"));
    expect(ok.status).toBe(200);
    const text = JSON.stringify(await ok.json());
    expect(text).not.toMatch(/SECRETKEY123/);
    expect(text).toMatch(/"coingeckoKeyConfigured":true/);
  });

  it("turns 503 after repeated board refresh failures and reports sampler and sample counts", async () => {
    process.env.COINGECKO_API_KEY = "CG-SECRETKEY123";
    const g = globalThis as unknown as { __lvrState: Record<string, unknown> };
    const { healthResponse: GET } = await import("../src/lib/health");
    const { gstate } = await import("../src/lib/gstate");
    const st = gstate<{ consecutiveFailures: number; lastError: string | null }>("board", () => ({ body: null, builtAt: null, inflight: null, lastAttemptAt: null, lastSuccessAt: null, lastError: null, consecutiveFailures: 0, lastBuildMs: null, refreshes: 0 }) as never);
    st.consecutiveFailures = 3;
    st.lastError = "no pool could be built (CoinGecko 429)";
    const res = await GET(new Request("http://x/api/health"));
    expect(res.status).toBe(503);
    const j = await res.json();
    expect(j.reasons.join(" ")).toMatch(/board refresh failed 3 times in a row/);
    expect(j.sampler).toHaveProperty("lastSuccessAgeSec");
    expect(Object.keys(j.samples.perPool)).toHaveLength(j.pools);
    expect(j.board.consecutiveFailures).toBe(3);
    void g;
  });
});
