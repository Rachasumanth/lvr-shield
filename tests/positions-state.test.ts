import { describe, expect, it } from "vitest";
import { classifyState, orient, orcaPriceAtTick } from "../src/lib/positions";

describe("position state classification", () => {
  it("is in range while lower <= tick < upper (Orca rule), including the lower boundary", () => {
    expect(classifyState(100, 0, 200)).toBe("in-range");
    expect(classifyState(0, 0, 200)).toBe("in-range");
    expect(classifyState(199, 0, 200)).toBe("in-range");
  });
  it("is above range at tick == upper and beyond, below range under lower", () => {
    expect(classifyState(200, 0, 200)).toBe("above-range");
    expect(classifyState(5000, 0, 200)).toBe("above-range");
    expect(classifyState(-1, 0, 200)).toBe("below-range");
    expect(classifyState(-100000, -50, 200)).toBe("below-range");
  });
  it("reports the state in the presentation orientation when the pool is flipped", () => {
    // Orca tick above the range means price of A in B is above; the CoinGecko price (B per... inverted) is below.
    expect(classifyState(300, 0, 200, true)).toBe("below-range");
    expect(classifyState(-5, 0, 200, true)).toBe("above-range");
    expect(classifyState(100, 0, 200, true)).toBe("in-range");
  });
  it("handles negative tick ranges", () => {
    expect(classifyState(-120, -200, -100)).toBe("in-range");
    expect(classifyState(-100, -200, -100)).toBe("above-range");
    expect(classifyState(-201, -200, -100)).toBe("below-range");
  });
});

describe("orientation of price and range", () => {
  const decA = 9;
  const decB = 6;
  const p = orcaPriceAtTick(-20000, decA, decB);
  it("keeps Orca orientation (B per A) when not flipped", () => {
    const o = orient(false, p, -22000, -18000, decA, decB);
    expect(o.P).toBeCloseTo(p, 12);
    expect(o.lo).toBeCloseTo(orcaPriceAtTick(-22000, decA, decB), 12);
    expect(o.hi).toBeCloseTo(orcaPriceAtTick(-18000, decA, decB), 12);
    expect(o.lo).toBeLessThan(o.hi);
  });
  it("inverts price and swaps the bounds when flipped, keeping lo < hi", () => {
    const o = orient(true, p, -22000, -18000, decA, decB);
    expect(o.P).toBeCloseTo(1 / p, 12);
    expect(o.lo).toBeCloseTo(1 / orcaPriceAtTick(-18000, decA, decB), 12);
    expect(o.hi).toBeCloseTo(1 / orcaPriceAtTick(-22000, decA, decB), 12);
    expect(o.lo).toBeLessThan(o.hi);
    expect(o.lo < o.P && o.P < o.hi).toBe(true);
  });
});
