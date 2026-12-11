import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reset = () => {
  (globalThis as unknown as { __lvrState?: unknown; __lvrCache?: unknown }).__lvrState = undefined;
  (globalThis as unknown as { __lvrCache?: { store: Map<string, unknown>; inflight: Map<string, unknown> } }).__lvrCache?.store.clear();
};

async function load(opts: { multi?: () => Promise<unknown>; snapshot?: (cfg: { address: string; name: string }) => Promise<unknown> } = {}) {
  vi.resetModules();
  reset();
  const calls = { multi: 0 };
  vi.doMock("../src/lib/coingecko", () => ({
    getPoolsMulti: async (addrs: string[]) => {
      calls.multi++;
      if (opts.multi) return opts.multi();
      return Object.fromEntries(addrs.map((a) => [a, { data: { attributes: { address: a } } }]));
    },
  }));
  let n = 0;
  vi.doMock("../src/lib/board", () => ({
    getCore: async (cfg: { address: string }) => ({ asOf: `core-${cfg.address}-${++n}` }),
    buildSnapshot: async (cfg: { address: string; name: string }) => (opts.snapshot ? opts.snapshot(cfg) : { address: cfg.address, name: cfg.name }),
  }));
  const mod = await import("../src/lib/boardData");
  const { POOLS } = await import("../src/lib/pools");
  return { ...mod, POOLS, calls };
}

describe("board stale-while-revalidate", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("../src/lib/coingecko");
    vi.doUnmock("../src/lib/board");
  });

  it("cold start builds and waits; the body's asOf is its build time", async () => {
    vi.setSystemTime(new Date("2026-12-11T10:00:00Z"));
    const m = await load();
    const b = await m.getBoard();
    expect(b.pools).toHaveLength(m.POOLS.length);
    expect(b.asOf).toBe("2026-12-11T10:00:00.000Z");
    expect(b.refresh.stale).toBe(false);
    expect(b.refresh.ageSec).toBe(0);
  });

  it("past the freshness window it serves the stale body at once and refreshes in the background, keeping asOf truthful", async () => {
    vi.setSystemTime(new Date("2026-12-11T10:00:00Z"));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let slow = false;
    const m = await load({
      snapshot: async (cfg) => {
        if (slow) await gate;
        return { address: cfg.address, name: cfg.name };
      },
    });
    const first = await m.getBoard();
    vi.setSystemTime(new Date("2026-12-11T10:05:00Z")); // 5 min later: older than the 60 s window (no background loop here)
    slow = true;
    const second = await m.getBoard(); // must not wait for the slow rebuild
    expect(second.asOf).toBe(first.asOf);
    expect(second.refresh.stale).toBe(true);
    expect(second.refresh.refreshing).toBe(true);
    expect(second.refresh.ageSec).toBe(300);
    release();
    await vi.waitFor(() => expect(m.refreshInfo()?.refreshing).toBe(false));
    const third = await m.getBoard();
    expect(third.asOf.startsWith("2026-12-11T10:05:0")).toBe(true); // built at the new time, not the old one
    expect(third.refresh.stale).toBe(false);
  });

  it("a failed refresh keeps serving the last good body, counts failures and reports the error without secrets", async () => {
    vi.setSystemTime(new Date("2026-12-11T10:00:00Z"));
    let fail = false;
    const m = await load({
      multi: async () => {
        if (fail) throw new Error("CoinGecko 500 for /x?x_cg_pro_api_key=abc&api-key=SECRET123 at https://pro-api.coingecko.com/api/v3");
        return Object.fromEntries((await import("../src/lib/pools")).POOLS.map((p) => [p.address, { data: { attributes: { address: p.address } } }]));
      },
    });
    const good = await m.getBoard();
    fail = true;
    for (let i = 1; i <= 3; i++) {
      vi.setSystemTime(new Date(`2026-12-11T10:0${i * 2}:00Z`));
      const b = await m.getBoard();
      expect(b.asOf).toBe(good.asOf); // still the good body
      await vi.waitFor(() => expect(m.boardStatus().consecutiveFailures).toBe(i));
    }
    const st = m.boardStatus();
    expect(st.lastError).not.toMatch(/SECRET123/);
    expect(st.lastError).not.toMatch(/https?:\/\//);
    expect(st.lastSuccessAt).toBe(Date.parse(good.asOf));
  });

  it("a build in which no pool could be read is a failure and never replaces a good body", async () => {
    vi.setSystemTime(new Date("2026-12-11T10:00:00Z"));
    let bad = false;
    const m = await load({
      snapshot: async (cfg) => {
        if (bad) throw new Error("rpc down");
        return { address: cfg.address, name: cfg.name };
      },
    });
    const good = await m.getBoard();
    bad = true;
    vi.setSystemTime(new Date("2026-12-11T10:03:00Z"));
    await expect(m.refreshBoard()).rejects.toThrow(/no pool could be built/);
    const after = await m.getBoard();
    expect(after.asOf).toBe(good.asOf);
    expect(after.pools).toHaveLength(good.pools.length);
  });
});
