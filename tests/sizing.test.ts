import { describe, expect, it } from "vitest";
import { composition, ellForDeposit, stressPlan, valuePerL, yieldModel, type YieldInputs } from "../src/lib/lvr";
import { DEFAULT_SIZE_USD, SIZE_OPTIONS, TVL_SHARE_FLAG, sizeAwareStatement, sizedYield, sizeTable, sizingInputs, widthTable, type SizingSnapshot } from "../src/lib/sizing";
import { tickArraySpan, tickArrayStart } from "../src/lib/format";

// ---- hand-computed fixture: P = 100, range [81, 121] so sqrt(P) = 10, sqrt(Pa) = 9, sqrt(Pb) = 11 ----
// value per unit L = (1/10 - 1/11) * 100 + (10 - 9) = 100/110 + 1 = 21/11 quote units.
// With L_eff = 1e6, quote USD = 1 and a $100,000 deposit: ell = 100000 / (21/11) = 1.1e6 / 21 = 52,380.952...
// dilution = L / (L + ell) = 21e6 / (21e6 + 1.1e6) = 21 / 22.1 = 0.950226244...
const BASE: YieldInputs = { P: 100, Pa: 81, Pb: 121, Lactive: 1e6, Lfee: 1e6, sigma: 0.8, feeRate: 0.0004, protocolFeeRate: 0, volumeQuotePerYear: 5e8, quoteUsd: 1 };

describe("position-size-aware yield: hand-computed", () => {
  it("value per unit liquidity is 21/11 for the fixture", () => {
    expect(valuePerL(100, 81, 121)).toBeCloseTo(21 / 11, 12);
    expect(composition(1, 100, 81, 121).value).toBeCloseTo(21 / 11, 12);
  });
  it("ell = D / quoteUsd / valuePerL", () => {
    expect(ellForDeposit(100_000, 1, 100, 81, 121)).toBeCloseTo(1.1e6 / 21, 6);
    expect(ellForDeposit(100_000, 2, 100, 81, 121)).toBeCloseTo(0.55e6 / 21, 6); // a quote token worth $2: half the quote units
    expect(ellForDeposit(0, 1, 100, 81, 121)).toBe(0);
    expect(ellForDeposit(1000, undefined, 100, 81, 121)).toBeNaN();
  });
  it("dilution, fee share, fee APR, LVR drag and net match the hand calculation", () => {
    const inf = yieldModel(BASE);
    const y = yieldModel(BASE, 100_000);
    // infinitesimal: fee per L = 0.0004 * 5e8 / 1e6 = 0.2 -> fee APR = 0.2 / (21/11) = 2.2/21; LVR per L = 0.64 * 10 / 4 = 1.6 -> drag = 17.6/21
    expect(inf.feeApr).toBeCloseTo(2.2 / 21, 12);
    expect(inf.lvrDrag).toBeCloseTo(17.6 / 21, 12);
    expect(y.ell).toBeCloseTo(1.1e6 / 21, 6);
    expect(y.dilution).toBeCloseTo(21 / 22.1, 12);
    expect(y.feeShare).toBeCloseTo(1.1 / 22.1, 12);
    expect(y.dilution + y.feeShare).toBeCloseTo(1, 12);
    expect(y.feeApr).toBeCloseTo((2.2 / 21) * (21 / 22.1), 12); // = 2.2 / 22.1
    expect(y.feeApr / inf.feeApr).toBeCloseTo(y.dilution, 12); // the definition of dilution
    expect(y.lvrDrag).toBeCloseTo(inf.lvrDrag, 15); // LVR per unit of the position's own liquidity does not depend on size
    expect(y.netApr).toBeCloseTo(2.2 / 22.1 - 17.6 / 21, 12);
    expect(y.depositUsd).toBe(100_000);
  });
  it("coverage and break-even volume at size: coverage == fee APR / LVR drag, and the break-even volume zeroes net yield", () => {
    const y = yieldModel(BASE, 100_000);
    expect(y.volumeCoverage).toBeCloseTo(y.feeApr / y.lvrDrag, 12);
    const atBreakeven = yieldModel({ ...BASE, volumeQuotePerYear: y.breakevenVolumeQuotePerYear }, 100_000);
    expect(atBreakeven.netApr).toBeCloseTo(0, 12);
    // V* = sigma^2 (L + ell) sqrt(P) / (4 lpFee) = 0.64 * (1e6 + 1.1e6/21) * 10 / (4 * 0.0004)
    expect(y.breakevenVolumeQuotePerYear).toBeCloseTo((0.64 * (1e6 + 1.1e6 / 21) * 10) / (4 * 0.0004), 3);
    const yBe = yieldModel({ ...BASE, sigma: y.breakevenSigma }, 100_000);
    expect(yBe.netApr).toBeCloseTo(0, 10);
  });
});

describe("size -> 0 reproduces the old (infinitesimal) result", () => {
  const inputs: YieldInputs[] = [BASE, { ...BASE, protocolFeeRate: 1300, Lfee: undefined, Lactive: 7.5e5 }, { ...BASE, P: 250, Pa: 225, Pb: 275, Lfee: 4e4, sigma: 0.6, volumeQuotePerYear: 4.9e7 }];
  it.each(inputs.map((x, k) => [k, x] as const))("input %i: no deposit and 0 are exactly the old numbers, a $0.000001 deposit matches to 1e-9", (_k, i) => {
    const old = yieldModel({ ...i, quoteUsd: undefined }); // the pre-sizing call shape
    const none = yieldModel(i);
    const zero = yieldModel(i, 0);
    for (const key of ["feeApr", "lvrDrag", "netApr", "breakevenSigma", "breakevenVolumeQuotePerYear", "volumeCoverage", "feeQuotePerYearPerL"] as const) {
      expect(none[key]).toBe(old[key]);
      expect(zero[key]).toBe(old[key]);
      expect(yieldModel(i, 1e-6)[key] / old[key]).toBeCloseTo(1, 9); // relative: break-even volumes are ~1e9
    }
    expect([none.depositUsd, none.ell, none.feeShare, none.dilution]).toEqual([0, 0, 0, 1]);
  });
  it("unusable fee side stays NaN (insufficient liquidity data) at every size", () => {
    const y = yieldModel({ ...BASE, Lfee: NaN }, 5000);
    expect([y.feeApr, y.netApr, y.dilution, y.feeShare].every(Number.isNaN)).toBe(true);
    expect(y.lvrDrag).toBeGreaterThan(0); // LVR does not depend on L
  });
  it("a deposit without a quote USD price cannot be sized: fee outputs are NaN, never a silent infinitesimal number", () => {
    const y = yieldModel({ ...BASE, quoteUsd: undefined }, 5000);
    expect(y.ell).toBeNaN();
    expect(y.feeApr).toBeNaN();
  });
  it("out of range: 0 fees, 0 LVR at any size", () => {
    const y = yieldModel({ ...BASE, P: 130 }, 5000);
    expect([y.feeApr, y.lvrDrag, y.netApr]).toEqual([0, 0, 0]);
  });
});

describe("monotonic in size", () => {
  const sizes = [1, 10, 100, 1e3, 5e3, 1e4, 5e4, 1e5, 1e6, 1e7];
  const ys = sizes.map((d) => yieldModel(BASE, d));
  it("dilution falls, fee share rises, fee APR and net yield fall, break-even volume rises as the deposit grows", () => {
    for (let k = 1; k < ys.length; k++) {
      expect(ys[k].dilution).toBeLessThan(ys[k - 1].dilution);
      expect(ys[k].feeShare).toBeGreaterThan(ys[k - 1].feeShare);
      expect(ys[k].feeApr).toBeLessThan(ys[k - 1].feeApr);
      expect(ys[k].netApr).toBeLessThan(ys[k - 1].netApr);
      expect(ys[k].breakevenVolumeQuotePerYear).toBeGreaterThan(ys[k - 1].breakevenVolumeQuotePerYear);
    }
  });
  it("the board sizes are ordered the same way and never exceed the infinitesimal figure", () => {
    const t = SIZE_OPTIONS.map((d) => sizedYield(BASE, d, 14e6));
    const inf = yieldModel(BASE);
    for (let k = 0; k < t.length; k++) {
      expect(t[k].netApr).toBeLessThan(inf.netApr);
      if (k) expect(t[k].netApr).toBeLessThan(t[k - 1].netApr);
    }
  });
});

// ---- TSLAx-like thin pool: effective liquidity worth ~$62K at +/-10%, fee/LVR = 3 for an infinitesimal position ----
const sigma = 0.6;
const lvrPerL = (sigma * sigma * Math.sqrt(250)) / 4;
const lpFee = 0.0002 * 0.87;
const L_THIN = 40_000;
const THIN: YieldInputs = { P: 250, Pa: 225, Pb: 275, Lactive: L_THIN, Lfee: L_THIN, sigma, feeRate: 0.0002, protocolFeeRate: 1300, volumeQuotePerYear: (3 * lvrPerL * L_THIN) / lpFee, quoteUsd: 1 };
const vOf = (P: number, Pa: number, Pb: number) => 2 * Math.sqrt(P) - P / Math.sqrt(Pb) - Math.sqrt(Pa); // closed form of value per unit L in range

describe("range width: invariant for an infinitesimal position, NOT at finite size", () => {
  it("infinitesimal: fee APR / LVR drag is 3.000 at every width (width scales the magnitude of net yield, never its sign)", () => {
    const rows = widthTable(THIN, 0, [1, 2, 5, 10, 25, 50, 90]);
    for (const r of rows) {
      expect(r.ratio).toBeCloseTo(3, 9);
      expect(r.netApr).toBeGreaterThan(0);
      expect(r.dilution).toBe(1);
    }
    expect(rows[0].netApr).toBeGreaterThan(rows[rows.length - 1].netApr); // magnitude does change
  });
  it("finite size ($50K on this $62K-TVL pool): the ratio is R0 * L / (L + ell) with ell = D / v(range), so it falls as the range narrows", () => {
    const rows = widthTable(THIN, 50_000, [2, 10, 25]);
    for (const r of rows) {
      const v = vOf(250, 250 * (1 - r.halfWidthPct / 100), 250 * (1 + r.halfWidthPct / 100));
      const ell = 50_000 / v;
      expect(r.ell).toBeCloseTo(ell, 6);
      expect(r.ratio).toBeCloseTo((3 * L_THIN) / (L_THIN + ell), 9); // hand formula
    }
    expect(rows[0].ratio).toBeLessThan(rows[1].ratio);
    expect(rows[1].ratio).toBeLessThan(rows[2].ratio);
  });
  it("finite size: the SIGN of net yield differs between a narrow and a wide range at $50K (narrow ±2% negative, wide ±25% positive)", () => {
    const [narrow, mid, wide] = widthTable(THIN, 50_000, [2, 10, 25]);
    expect(narrow.netApr).toBeLessThan(0);
    expect(wide.netApr).toBeGreaterThan(0);
    expect(mid.ratio).toBeGreaterThan(1); // ±10%: dilution x0.55 on a ratio of 3
    // ... while the same three ranges for an infinitesimal position all have net > 0
    for (const r of widthTable(THIN, 0, [2, 10, 25])) expect(r.netApr).toBeGreaterThan(0);
  });
});

describe("sizedYield flags and the size table", () => {
  it("flags a deposit above 10% of TVL and words it as asked", () => {
    const a = sizedYield(THIN, 5_000, 40_000); // 12.5%
    expect(a.depositShareOfTvl).toBeCloseTo(0.125, 12);
    expect(a.tvlFlag).toBe(true);
    expect(a.tvlNote).toBe("size is 12.5% of TVL: fees diluted");
    const b = sizedYield(THIN, 5_000, 60_000); // 8.3%
    expect(b.tvlFlag).toBe(false);
    expect(b.tvlNote).toBeNull();
    expect(sizedYield(THIN, 5_000, 50_000).tvlFlag).toBe(false); // exactly 10% is not above 10%
    expect(TVL_SHARE_FLAG).toBe(0.1);
  });
  it("sizeTable covers $1K/$5K/$10K/$50K with the default $5K among them", () => {
    expect([...SIZE_OPTIONS]).toEqual([1000, 5000, 10000, 50000]);
    expect(SIZE_OPTIONS).toContain(DEFAULT_SIZE_USD);
    const snap = fakeSnap();
    const t = sizeTable(snap);
    expect(t.map((x) => x.depositUsd)).toEqual([1000, 5000, 10000, 50000]);
    expect(t.every((x, k) => k === 0 || x.netApr < t[k - 1].netApr)).toBe(true);
  });
});

function fakeSnap(): SizingSnapshot {
  return {
    inspection: { P: THIN.P, Lactive_real: THIN.Lactive, Lfee_real: L_THIN, sigmaAnnualized: sigma, feeRate: 0.0002, protocolFeeRatePct: 13, volumeQuotePerYear: THIN.volumeQuotePerYear, quoteUsd: 1 },
    model: { range: { lo: 225, hi: 275, tickLower: 0, tickUpper: 0, pct: 10 } },
    measured: { tvlUsd: 62_000 },
  } as unknown as SizingSnapshot;
}

describe("size-aware planner statement (replaces the old 'width scales both by the same factor' sentence)", () => {
  it("shows the numbers for the size and the ratio at three widths, and states the infinitesimal invariance precisely", () => {
    const st = sizeAwareStatement(fakeSnap(), 50_000);
    expect(st.rows.map((r) => r.halfWidthPct)).toEqual([2, 10, 25]);
    expect(st.headline).toContain("$50.0K");
    expect(st.widths).toContain("±2% / ±10% / ±25%");
    expect(st.widths).toMatch(/\d\.\d\d× \/ \d\.\d\d× \/ \d\.\d\d×/);
    expect(st.why).toContain("infinitesimal");
    expect(st.why).toContain("never its sign");
    expect(st.why).toContain("the sign of net yield differs between these widths"); // thin pool, big deposit
    expect(st.infinitesimalRatio).toBeCloseTo(3, 9);
    expect(st.headline + st.widths + st.why).not.toMatch(/NaN|undefined/);
    // small deposit on the same pool: no sign change is claimed
    expect(sizeAwareStatement(fakeSnap(), 1).why).not.toContain("the sign of net yield differs");
  });
  it("sizingInputs rebuilds the model inputs of a snapshot", () => {
    const i = sizingInputs(fakeSnap());
    expect(i.protocolFeeRate).toBe(1300);
    expect(yieldModel(i, 1000).netApr).toBeCloseTo(yieldModel(THIN, 1000).netApr, 9);
  });
});

describe("stress planner at size", () => {
  it("fixes ell at the entry price: baseline equals yieldModel at size, sigma shocks keep the same fee APR, downtimes can be reused", () => {
    const base = THIN;
    const inf = stressPlan(base, 7, undefined, { paths: 50 });
    const at = stressPlan(base, 7, undefined, { depositUsd: 10_000, downtimes: inf.map((r) => r.downtime) });
    const y = yieldModel(base, 10_000);
    const baseline = at.find((r) => r.label === "Baseline")!;
    expect(baseline.feeApr).toBeCloseTo(y.feeApr, 12);
    expect(baseline.netApr).toBeCloseTo(y.netApr, 12);
    expect(at.find((r) => r.label === "σ ×2")!.feeApr).toBeCloseTo(y.feeApr, 12); // sigma does not change fees
    expect(baseline.feeApr).toBeLessThan(inf[0].feeApr);
    at.forEach((r, k) => expect(r.downtime).toBe(inf[k].downtime)); // same object: no re-simulation
    // no deposit: identical to the old call shape
    expect(stressPlan(base, 7, undefined, { paths: 50 })[0].netApr).toBe(yieldModel(base).netApr);
  });
});

describe("tick array helpers (task 3)", () => {
  it("start index is floor(tick / (88 * spacing)) * (88 * spacing), also for negative ticks", () => {
    expect(tickArraySpan(64)).toBe(5632);
    expect(tickArrayStart(0, 64)).toBe(0);
    expect(tickArrayStart(5631, 64)).toBe(0);
    expect(tickArrayStart(5632, 64)).toBe(5632);
    expect(tickArrayStart(-1, 64)).toBe(-5632);
    expect(tickArrayStart(-28683, 8)).toBe(-28864); // -28683 / 704 = -40.74 -> floor -41 -> -41 * 704
  });
});
