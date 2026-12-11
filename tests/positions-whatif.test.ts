import { describe, expect, it } from "vitest";
import { decreaseLiquidityQuote, tickIndexToSqrtPrice } from "@orca-so/whirlpools-core";
import { composition } from "../src/lib/lvr";
import { liquidityToReal, orcaPriceAtTick, orient, whatIf, SHOCKS_PCT } from "../src/lib/positions";

describe("shock what-if", () => {
  const ell = 1000;
  const P = 100;
  const lo = 80;
  const hi = 130;
  const now = composition(ell, P, lo, hi);

  it("uses the four documented shocks", () => expect([...SHOCKS_PCT]).toEqual([-25, -10, 10, 25]));

  it("equals composition() at the shocked price, against the value now", () => {
    const rows = whatIf(ell, P, lo, hi, null);
    expect(rows.map((r) => r.shockPct)).toEqual([-25, -10, 10, 25]);
    for (const r of rows) {
      const c = composition(ell, P * (1 + r.shockPct / 100), lo, hi);
      expect(r.valueQuote).toBeCloseTo(c.value, 9);
      expect(r.price).toBeCloseTo(P * (1 + r.shockPct / 100), 9);
      expect(r.changePct).toBeCloseTo((c.value / now.value - 1) * 100, 9);
      expect(r.state).toBe(c.state);
      expect(r.valueUsd).toBeNull(); // no USD price given: n/a, never invented
    }
  });

  it("compares with holding the amounts held now: never better than holding inside a range, and equal below the range", () => {
    for (const r of whatIf(ell, P, lo, hi, null)) {
      const hold = now.base * (P * (1 + r.shockPct / 100)) + now.quote;
      expect(r.vsHoldingNowPct).toBeCloseTo(((r.valueQuote as number) / hold - 1) * 100, 9);
      expect(r.vsHoldingNowPct as number).toBeLessThanOrEqual(1e-9);
    }
    // position entirely in base (below range): value tracks the price one for one, so it equals holding
    const below = whatIf(ell, 70, lo, hi, null);
    for (const r of below.filter((x) => x.state === "below-range")) {
      expect(r.vsHoldingNowPct as number).toBeCloseTo(0, 9);
      expect(r.changePct as number).toBeCloseTo(r.shockPct, 9);
    }
  });

  it("scales to USD with the quote price and is n/a without liquidity value", () => {
    const rows = whatIf(ell, P, lo, hi, 2);
    expect(rows[0].valueUsd).toBeCloseTo((rows[0].valueQuote as number) * 2, 9);
    const empty = whatIf(0, P, lo, hi, 2);
    for (const r of empty) {
      expect(r.changePct).toBeNull();
      expect(r.vsHoldingNowPct).toBeNull();
    }
  });

  it("a fully-quote position (above range) is flat in quote units and the upward shocks stay flat", () => {
    const rows = whatIf(ell, 150, lo, hi, null);
    for (const r of rows.filter((x) => x.shockPct > 0)) expect(r.changePct as number).toBeCloseTo(0, 9);
  });
});

describe("composition agrees with the Orca SDK amounts (the numbers we display)", () => {
  // A synthetic pool: token A 9 decimals, token B 6 decimals, current tick 50_000, position [40_000, 60_000], liquidity 5e12 raw.
  const decA = 9;
  const decB = 6;
  const liquidity = 5_000_000_000_000n;
  const cases = [
    { tick: 50_000, lo: 40_000, hi: 60_000 }, // in range
    { tick: 30_000, lo: 40_000, hi: 60_000 }, // below range: all A
    { tick: 70_000, lo: 40_000, hi: 60_000 }, // above range: all B
  ];
  for (const flipped of [false, true]) {
    for (const c of cases) {
      it(`${flipped ? "flipped" : "plain"} orientation, current tick ${c.tick}`, () => {
        const sqrt = tickIndexToSqrtPrice(c.tick);
        const q = decreaseLiquidityQuote(liquidity, 0, sqrt, c.lo, c.hi);
        const pOrca = orcaPriceAtTick(c.tick, decA, decB); // tick price vs sqrtPrice price differ by < 1e-12 relative
        const o = orient(flipped, pOrca, c.lo, c.hi, decA, decB);
        const comp = composition(liquidityToReal(liquidity, decA, decB), o.P, o.lo, o.hi);
        const [baseRaw, quoteRaw] = flipped ? [q.tokenEstB, q.tokenEstA] : [q.tokenEstA, q.tokenEstB];
        const [baseDec, quoteDec] = flipped ? [decB, decA] : [decA, decB];
        const sdkBase = Number(baseRaw) / 10 ** baseDec;
        const sdkQuote = Number(quoteRaw) / 10 ** quoteDec;
        if (sdkBase > 0) expect(Math.abs(comp.base / sdkBase - 1)).toBeLessThan(1e-6);
        else expect(comp.base).toBe(0);
        if (sdkQuote > 0) expect(Math.abs(comp.quote / sdkQuote - 1)).toBeLessThan(1e-6);
        else expect(comp.quote).toBe(0);
      });
    }
  }
});
