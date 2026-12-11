import { describe, expect, it } from "vitest";
import { yieldModel } from "../src/lib/lvr";
import { BoundedTtlCache, capPositions, fin, MAX_POSITIONS, modelForRange, NOT_CURATED, type ModelInputs } from "../src/lib/positions";

const mk = (i: number, liquidity: bigint) => ({ address: `pos${String(i).padStart(3, "0")}`, liquidity });

describe("response shaping and truncation", () => {
  it("caps at 25 and says so", () => {
    expect(MAX_POSITIONS).toBe(25);
    const items = Array.from({ length: 40 }, (_, i) => mk(i, BigInt(i + 1)));
    const r = capPositions(items);
    expect(r.shown).toHaveLength(25);
    expect(r.total).toBe(40);
    expect(r.truncated).toBe(true);
  });
  it("does not truncate at exactly 25 or below", () => {
    expect(capPositions(Array.from({ length: 25 }, (_, i) => mk(i, 1n))).truncated).toBe(false);
    const r = capPositions([]);
    expect(r).toEqual({ shown: [], total: 0, truncated: false });
  });
  it("keeps positions with liquidity first, largest first, empty ones last, deterministically", () => {
    const items = [mk(1, 0n), mk(2, 50n), mk(3, 0n), mk(4, 900n), mk(5, 50n)];
    const r = capPositions(items, 3);
    expect(r.shown.map((x) => x.address)).toEqual(["pos004", "pos002", "pos005"]);
    expect(capPositions([...items].reverse(), 3).shown.map((x) => x.address)).toEqual(["pos004", "pos002", "pos005"]);
  });
  it("fin() turns non-finite numbers into null so JSON never carries NaN", () => {
    expect(fin(NaN)).toBeNull();
    expect(fin(Infinity)).toBeNull();
    expect(fin(0)).toBe(0);
    expect(JSON.stringify({ a: fin(NaN) })).toBe('{"a":null}');
  });
});

describe("modeled yield for a position's range", () => {
  const m: ModelInputs = { P: 100, sigma: 0.8, Lfee: 1e6, Lactive: 2e6, feeRate: 0.0004, protocolFeeRate: 1300, volumeQuotePerYear: 5e9, quoteUsd: 1, asOf: "2026-01-01T00:00:00Z", volume24hUsd: 1e7 };
  it("is exactly the board's yieldModel for that range", () => {
    const r = modelForRange(m, 100, 90, 115, 10n);
    const y = yieldModel({ P: 100, Pa: 90, Pb: 115, Lactive: m.Lactive, Lfee: m.Lfee, sigma: m.sigma, feeRate: m.feeRate, protocolFeeRate: m.protocolFeeRate, volumeQuotePerYear: m.volumeQuotePerYear });
    expect(r.status).toBe("modeled");
    if (r.status === "modeled") {
      expect(r.label).toBe("MODEL ESTIMATE");
      expect(r.feeApr).toBe(y.feeApr);
      expect(r.lvrDrag).toBe(y.lvrDrag);
      expect(r.netApr).toBeCloseTo(y.feeApr - y.lvrDrag, 12);
      expect(r.inRange).toBe(true);
    }
  });
  it("a narrower range scales fee APR and LVR drag by the same factor (sign of net unchanged)", () => {
    const wide = modelForRange(m, 100, 70, 140, 10n);
    const narrow = modelForRange(m, 100, 95, 105, 10n);
    if (wide.status !== "modeled" || narrow.status !== "modeled") throw new Error("expected modeled");
    expect((narrow.feeApr as number) / (wide.feeApr as number)).toBeCloseTo((narrow.lvrDrag as number) / (wide.lvrDrag as number), 9);
    expect(Math.sign(narrow.netApr as number)).toBe(Math.sign(wide.netApr as number));
  });
  it("is 0 fees and 0 LVR out of range, not a guess", () => {
    const r = modelForRange(m, 100, 120, 140, 10n);
    expect(r.status === "modeled" && r.inRange).toBe(false);
    if (r.status === "modeled") expect([r.feeApr, r.lvrDrag, r.netApr]).toEqual([0, 0, 0]);
  });
  it("reports n/a with a reason when inputs are missing (never NaN)", () => {
    expect(modelForRange(m, 100, 90, 115, 0n)).toMatchObject({ status: "n/a", reason: expect.stringContaining("no liquidity") });
    expect(modelForRange({ ...m, sigma: NaN }, 100, 90, 115, 1n)).toMatchObject({ status: "n/a", reason: expect.stringContaining("sigma") });
    expect(modelForRange({ ...m, Lfee: NaN }, 100, 90, 115, 1n)).toMatchObject({ status: "n/a", reason: expect.stringContaining("L_eff") });
  });
  it("uses the documented text for pools outside the curated list", () => expect(NOT_CURATED).toBe("not modeled: pool not in the curated list"));
});

describe("per-owner cache", () => {
  it("serves a hit within the TTL, reloads after it, and de-duplicates in-flight loads", async () => {
    let t = 0;
    const c = new BoundedTtlCache<number>(30_000, 10, () => t);
    let calls = 0;
    const load = async () => ++calls;
    const [a, b] = await Promise.all([c.get("x", load), c.get("x", load)]);
    expect([a, b, calls]).toEqual([1, 1, 1]);
    t = 29_999;
    expect(await c.get("x", load)).toBe(1);
    t = 30_000;
    expect(await c.get("x", load)).toBe(2);
  });
  it("is bounded (oldest evicted) and does not cache failures", async () => {
    const c = new BoundedTtlCache<number>(30_000, 3);
    for (let i = 0; i < 10; i++) await c.get(`k${i}`, async () => i);
    expect(c.size).toBe(3);
    let n = 0;
    await expect(c.get("bad", async () => { n++; throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(c.get("bad", async () => { n++; throw new Error("boom"); })).rejects.toThrow("boom");
    expect(n).toBe(2);
  });
});
