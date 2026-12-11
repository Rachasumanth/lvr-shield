import { describe, expect, it } from "vitest";
import { mockCompare, SELF } from "./compare-mocks";

describe("compare: siblings found on-chain, priced by CoinGecko when indexed", () => {
  it("shows a pool CoinGecko does not index as on-chain only: no TVL, no volume, no yield, no invented number", async () => {
    const m = await mockCompare([
      { index: 2, ts: 2, fee: 200, tvl: 1e5, vol: 3e5 }, // indexed
      { index: 8, ts: 8, fee: 500, L: 5n * 10n ** 13n }, // not listed at all
      { index: 16, ts: 16, fee: 1600, L: 7n * 10n ** 13n, tvl: null, vol: null }, // listed with null TVL / volume
      { index: 64, ts: 64, fee: 3000, L: 0n }, // not indexed and no active liquidity: dropped with a reason
    ]);
    const out = await m.run();
    const row = (i: number) => out.rows.find((r) => r.address === m.addrOf(i))!;
    expect(out.rows.map((r) => r.address)).toEqual([SELF, m.addrOf(2), m.addrOf(16), m.addrOf(8)]); // indexed first; then on-chain-only by L
    for (const i of [8, 16]) {
      const r = row(i);
      expect(r.indexed).toBe(false);
      expect(r.marketNote).toBe("not indexed by CoinGecko: on-chain liquidity only");
      expect(r.tvlUsd).toBeNull();
      expect(r.volume24hUsd).toBeNull();
      expect(r.lSource).toBe("one-tick");
      expect([r.sigma, r.feeApr, r.lvrDrag, r.netApr, r.volumeCoverage].every((x) => Number.isNaN(x))).toBe(true);
      expect(r.activeL).toBeGreaterThan(0);
      expect(r.price).toBeGreaterThan(0);
      expect(r.feeTierPct).toBeCloseTo(i === 8 ? 0.05 : 0.16, 9);
    }
    expect(out.skipped.find((s) => s.address === m.addrOf(64))!.reason).toMatch(/not indexed by CoinGecko and zero active liquidity/);
    expect(JSON.parse(JSON.stringify(out)).rows[2].tvlUsd).toBeNull(); // survives JSON as null, not 0
    // no candles are requested for pools CoinGecko has no data for
    expect(m.calls.ohlcv.filter((a) => a !== SELF)).toEqual([m.addrOf(2)]);
    m.unmock();
  });

  it("an adaptive sibling without an Orca 24h fee is priced at its base fee and flagged as a lower bound", async () => {
    const m = await mockCompare([{ index: 1027, ts: 2, fee: 200, tvl: 1e5, vol: 2e5 }]);
    const out = await m.run();
    const r = out.rows[1];
    expect(r.adaptive).toBe(true);
    expect(r.feeTierIndex).toBe(1027);
    expect(r.feeLowerBound).toBe(true);
    expect(r.effectiveFeePct).toBeCloseTo(r.feeTierPct, 12);
    m.unmock();
  });

  it("a pool CoinGecko lists as USDC / SOL (reverse order) gets the same fee APR as the same pool listed as SOL / USDC", async () => {
    const m = await mockCompare([
      { index: 2, ts: 8, fee: 200, tvl: 1e5, vol: 3e5, L: 3n * 10n ** 13n },
      { index: 8, ts: 8, fee: 200, tvl: 1e5, vol: 3e5, L: 3n * 10n ** 13n, inverted: true },
    ]);
    const out = await m.run();
    const a = out.rows.find((r) => r.address === m.addrOf(2))!;
    const b = out.rows.find((r) => r.address === m.addrOf(8))!;
    expect(b.feeApr).toBeCloseTo(a.feeApr, 9); // quote USD price taken from the right side of the CoinGecko record
    expect(Number.isFinite(b.netApr)).toBe(true);
    m.unmock();
  });

  it("a listed pool with zero 24h volume keeps its TVL but gets no candle request, no σ and no yield figures", async () => {
    const m = await mockCompare([{ index: 2, ts: 2, fee: 200, tvl: 5000, vol: 0 }]);
    const out = await m.run();
    const r = out.rows[1];
    expect(m.calls.ohlcv.filter((a) => a !== SELF)).toEqual([]);
    expect(r.indexed).toBe(true);
    expect(r.tvlUsd).toBe(5000);
    expect(r.volume24hUsd).toBe(0);
    expect([r.sigma, r.feeApr, r.lvrDrag, r.netApr].every((x) => Number.isNaN(x))).toBe(true);
    expect(r.yieldNote).toMatch(/no trades in the last 24h/);
    expect(out.rows[0].yieldNote).toBeNull(); // the curated pool's own row is never blanked
    m.unmock();
  });

  it("says so when the pair has no other Whirlpool", async () => {
    const m = await mockCompare([]);
    const out = await m.run();
    expect(out.siblings).toBe(0);
    expect(out.message).toMatch(/No other initialized Orca Whirlpool/);
    expect(out.discovery.notInitialized).toBe(21);
    m.unmock();
  });
});
