import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Candle } from "../src/lib/coingecko";

const c = (t: number, v = 1): Candle => ({ t, o: 1, h: 1, l: 1, c: 1, v });
const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const nowSec = NOW / 1000;

async function load(opts: { cg?: (path: string, ttl: number) => Promise<unknown> } = {}) {
  vi.resetModules();
  (globalThis as unknown as { __lvrCache?: unknown }).__lvrCache = undefined;
  const full = vi.fn(async () => Array.from({ length: 2016 }, (_, i) => c(nowSec - (2016 - i) * 300, 10)));
  const cgMock = vi.fn(opts.cg ?? (async () => ({ data: { attributes: { ohlcv_list: [] } } })));
  vi.doMock("../src/lib/coingecko", () => ({ getPoolOhlcv: full, cg: cgMock }));
  const mod = await import("../src/lib/candles5m");
  return { ...mod, full, cgMock };
}

describe("incremental 5m candles", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("../src/lib/coingecko");
  });

  it("first call is the full fetch; a refresh after the TTL is ONE small call that merges and revises the newest candle", async () => {
    const m = await load({
      cg: async () => ({ data: { attributes: { ohlcv_list: [[nowSec - 300 * 3 - 600, 1, 1, 1, 1, 99], [nowSec - 300, 1, 1, 1, 1, 7], [nowSec - 100, 1, 1, 1, 1, 5]] } } }),
    });
    const first = await m.getCandles5m("POOL", 7);
    expect(m.full).toHaveBeenCalledTimes(1);
    expect(first).toHaveLength(2016);
    expect(await m.getCandles5m("POOL", 7)).toBe(first); // within the TTL: no call at all
    vi.setSystemTime(NOW + 6 * 60_000);
    const second = await m.getCandles5m("POOL", 7);
    expect(m.full).toHaveBeenCalledTimes(1); // still no second full fetch
    expect(m.cgMock).toHaveBeenCalledTimes(1);
    const path = String(m.cgMock.mock.calls[0][0]);
    expect(path).toMatch(/\/ohlcv\/minute\?aggregate=5&before_timestamp=\d+&limit=\d+&currency=token&include_empty_intervals=false/);
    expect(Number(/limit=(\d+)/.exec(path)![1])).toBeLessThan(30); // a handful of candles, not 1000
    expect(second.find((x) => x.t === nowSec - 300)!.v).toBe(7); // new candle added
    expect(second.find((x) => x.t === nowSec - 300 * 3 - 600)!.v).toBe(99); // the revised one replaced the held candle
    for (let i = 1; i < second.length; i++) expect(second[i].t).toBeGreaterThan(second[i - 1].t);
    expect(second[0].t).toBeGreaterThanOrEqual(nowSec + 360 - 7 * 86400); // rolled forward: the oldest candles drop out of the 7-day window
  });

  it("falls back to the held history for up to 30 minutes when a refresh fails, then throws", async () => {
    let boom = false;
    const m = await load({
      cg: async () => {
        if (boom) throw new Error("CoinGecko 500");
        return { data: { attributes: { ohlcv_list: [] } } };
      },
    });
    await m.getCandles5m("POOL", 7);
    boom = true;
    vi.setSystemTime(NOW + 10 * 60_000);
    expect((await m.getCandles5m("POOL", 7)).length).toBe(2016);
    vi.setSystemTime(NOW + 40 * 60_000);
    await expect(m.getCandles5m("POOL", 7)).rejects.toThrow(/500/);
  });

  it("rebuilds the full history every 6 hours", async () => {
    const m = await load();
    await m.getCandles5m("POOL", 7);
    vi.setSystemTime(NOW + 6 * 3600_000 + 60_000);
    await m.getCandles5m("POOL", 7);
    expect(m.full).toHaveBeenCalledTimes(2);
  });

  it("limit covers the time since the newest candle, capped at 1000", async () => {
    const m = await load();
    expect(m.recentLimit(1_000_000, 1_000_000 - 900)).toBe(7); // 15 min -> 3 candles + 4 overlap
    expect(m.recentLimit(1_000_000, 1_000_000 - 10)).toBe(5);
    expect(m.recentLimit(1_000_000, 1_000_000 - 10 * 86400)).toBe(1000);
  });
});

describe("cache eviction", () => {
  it("drops long-expired entries on a slow sweep so a server running for days does not hold every time bucket", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.resetModules();
    (globalThis as unknown as { __lvrCache?: unknown }).__lvrCache = undefined;
    const { cached, cacheSize } = await import("../src/lib/cache");
    for (let i = 0; i < 150; i++) await cached(`k${i}`, 60_000, async () => i);
    expect(cacheSize()).toBe(150);
    vi.setSystemTime(NOW + 2 * 3600_000);
    for (let i = 0; i < 60; i++) await cached(`new${i}`, 60_000, async () => i); // crosses the 200th set -> sweep
    expect(cacheSize()).toBe(60); // the 150 two-hour-old entries are gone
    vi.useRealTimers();
  });
});
