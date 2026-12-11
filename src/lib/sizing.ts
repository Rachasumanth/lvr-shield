// Position-size-aware yield on top of an existing snapshot (cheap pure math: no CoinGecko call, no RPC call, no snapshot rebuild).
// The board, the pool page and /api/plan all derive their size-dependent numbers from the same cached core through these functions.
// Model: see "Position size" in lvr.ts. Fee share = ell / (L_eff + ell); LVR per unit of the position's own liquidity does not change.
import type { Snapshot } from "./board";
import { yieldModel, type YieldInputs } from "./lvr";
import { mult, pct, usd } from "./format";

/** Deposit sizes offered on the board and in the pool page's net-yield table (USD). */
export const SIZE_OPTIONS = [1_000, 5_000, 10_000, 50_000] as const;
export const DEFAULT_SIZE_USD = 5_000;
/** A deposit above this share of the pool's TVL is flagged ("fees diluted"): the pool is small relative to the position. */
export const TVL_SHARE_FLAG = 0.1;
/** Accepted range for a free-form deposit (/api/plan, the pool page's custom size), USD. */
export const DEPOSIT_MIN_USD = 1;
export const DEPOSIT_MAX_USD = 10_000_000;
/** Half-widths (percent of the price) of the three ranges compared in the planner's size-aware statement. */
export const WIDTH_COMPARE_PCT = [2, 10, 25] as const;

export type SizingSnapshot = Pick<Snapshot, "inspection"> & { model: Pick<Snapshot["model"], "range">; measured: Pick<Snapshot["measured"], "tvlUsd"> };

/** The yield-model inputs of a snapshot (the same numbers buildSnapshot fed to yieldModel), plus the quote USD price needed to size a deposit. */
export function sizingInputs(s: SizingSnapshot): YieldInputs {
  const i = s.inspection;
  return { P: i.P, Pa: s.model.range.lo, Pb: s.model.range.hi, Lactive: i.Lactive_real, Lfee: i.Lfee_real, sigma: i.sigmaAnnualized, feeRate: i.feeRate, protocolFeeRate: Math.round(i.protocolFeeRatePct * 100), volumeQuotePerYear: i.volumeQuotePerYear, quoteUsd: i.quoteUsd };
}

export type SizedYield = {
  depositUsd: number;
  inRange: boolean;
  ell: number;
  feeShare: number; // ell / (L_eff + ell)
  dilution: number; // fee APR at this size / fee APR of an infinitesimal position
  feeApr: number;
  lvrDrag: number;
  netApr: number;
  volumeCoverage: number; // fee APR / LVR drag at this size
  breakevenVolumeUsdPerDay: number; // pool volume at which net yield = 0 for a position of this size
  depositShareOfTvl: number; // depositUsd / pool TVL
  tvlFlag: boolean; // depositShareOfTvl > TVL_SHARE_FLAG
  tvlNote: string | null; // "size is 12% of TVL: fees diluted"
};

export function sizedYield(inputs: YieldInputs, depositUsd: number, tvlUsd: number): SizedYield {
  const y = yieldModel(inputs, depositUsd);
  const share = tvlUsd > 0 ? depositUsd / tvlUsd : NaN;
  const tvlFlag = Number.isFinite(share) && share > TVL_SHARE_FLAG;
  return {
    depositUsd,
    inRange: y.inRange,
    ell: y.ell,
    feeShare: y.feeShare,
    dilution: y.dilution,
    feeApr: y.feeApr,
    lvrDrag: y.lvrDrag,
    netApr: y.netApr,
    volumeCoverage: y.volumeCoverage,
    breakevenVolumeUsdPerDay: inputs.quoteUsd && inputs.quoteUsd > 0 ? (y.breakevenVolumeQuotePerYear / 365) * inputs.quoteUsd : NaN,
    depositShareOfTvl: share,
    tvlFlag,
    tvlNote: tvlFlag ? `size is ${(share * 100).toFixed(share < 1 ? 1 : 0)}% of TVL: fees diluted` : null,
  };
}

export const sizedYieldOf = (s: SizingSnapshot, depositUsd: number): SizedYield => sizedYield(sizingInputs(s), depositUsd, s.measured.tvlUsd);
export const sizeTable = (s: SizingSnapshot, sizes: readonly number[] = SIZE_OPTIONS): SizedYield[] => sizes.map((d) => sizedYieldOf(s, d));

export type WidthRow = { halfWidthPct: number; feeApr: number; lvrDrag: number; netApr: number; ratio: number; dilution: number; ell: number };

/** Fee APR ÷ LVR drag at several symmetric range half-widths (unsnapped ranges around the current price) for one deposit size. */
export function widthTable(inputs: YieldInputs, depositUsd: number, halfWidthsPct: readonly number[] = WIDTH_COMPARE_PCT): WidthRow[] {
  return halfWidthsPct.map((w) => {
    const y = yieldModel({ ...inputs, Pa: inputs.P * (1 - w / 100), Pb: inputs.P * (1 + w / 100), ell: undefined }, depositUsd);
    return { halfWidthPct: w, feeApr: y.feeApr, lvrDrag: y.lvrDrag, netApr: y.netApr, ratio: y.lvrDrag > 0 ? y.feeApr / y.lvrDrag : NaN, dilution: y.dilution, ell: y.ell };
  });
}

/**
 * The planner's size-aware statement, computed from the numbers (replaces the old "range width scales both by the same factor" sentence, which holds only for
 * an infinitesimal position). Returns plain text lines so the UI and the tests read the same thing.
 */
export function sizeAwareStatement(s: SizingSnapshot, depositUsd: number): { headline: string; widths: string; why: string; rows: WidthRow[]; infinitesimalRatio: number } {
  const inputs = sizingInputs(s);
  const here = sizedYield(inputs, depositUsd, s.measured.tvlUsd);
  const rows = widthTable(inputs, depositUsd);
  const inf = yieldModel(inputs);
  const infRatio = inf.lvrDrag > 0 ? inf.feeApr / inf.lvrDrag : NaN;
  const signs = new Set(rows.filter((r) => Number.isFinite(r.netApr) && r.netApr !== 0).map((r) => Math.sign(r.netApr)));
  const headline = `At ${usd(depositUsd)} in the current range your position adds ${Number.isFinite(here.ell) ? here.ell.toExponential(2) : "n/a"} liquidity and earns ${pct(here.feeShare, 2)} of the pool's in-range fees (dilution ×${Number.isFinite(here.dilution) ? here.dilution.toFixed(2) : "n/a"}): fee APR ${pct(here.feeApr)} ÷ LVR drag ${pct(here.lvrDrag)} = ${mult(here.volumeCoverage)}, net ${pct(here.netApr)}${here.tvlNote ? ` (${here.tvlNote})` : ""}.`;
  const widths = `Fee APR ÷ LVR drag for ${usd(depositUsd)} at ±${rows.map((r) => `${r.halfWidthPct}%`).join(" / ±")}: ${rows.map((r) => mult(r.ratio)).join(" / ")} (net ${rows.map((r) => pct(r.netApr)).join(" / ")}; dilution ×${rows.map((r) => (Number.isFinite(r.dilution) ? r.dilution.toFixed(2) : "n/a")).join(" / ×")}).`;
  const why = `For an infinitesimal position this ratio is ${mult(infRatio)} at every width, so width only scales the size of net yield, never its sign. At a finite size a narrower range needs more liquidity per dollar, so your position is a larger share of the pool and dilutes its own fees: the ratio falls as the range narrows${signs.size > 1 ? ", and here the sign of net yield differs between these widths" : ""}.`;
  return { headline, widths, why, rows, infinitesimalRatio: infRatio };
}
