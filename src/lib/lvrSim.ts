// Numerical check of the locked LVR formula against the definition (not used in production paths).
// Discrete LVR per step = (market-price value of the base the pool sold) - (quote the pool actually received).
import { composition, lvrRatePerYear } from "./lvr";

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type LvrSimResult = { measuredLvr: number; formulaLvr: number; ratio: number; outOfRangeFraction: number; paths: number; flips: number };

export function simulateLvrVsFormula(opts: { P0: number; Pa: number; Pb: number; L: number; sigma: number; years: number; steps: number; paths: number; seed?: number }): LvrSimResult {
  const { P0, Pa, Pb, L, sigma, years, steps, paths } = opts;
  const rnd = mulberry32(opts.seed ?? 1);
  const gauss = () => {
    let u = 0;
    while (u === 0) u = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
  };
  const dt = years / steps;
  let measured = 0;
  let formula = 0;
  let outSteps = 0;
  let flips = 0;
  for (let p = 0; p < paths; p++) {
    let P = P0;
    let comp = composition(L, P, Pa, Pb);
    for (let s = 0; s < steps; s++) {
      const Pn = P * Math.exp(-0.5 * sigma * sigma * dt + sigma * Math.sqrt(dt) * gauss());
      const next = composition(L, Pn, Pa, Pb);
      const dx = next.base - comp.base;
      const dy = next.quote - comp.quote;
      measured += Pn * -dx - dy;
      if (P > Pa && P < Pb) formula += lvrRatePerYear(sigma, L, P) * dt;
      else outSteps++;
      if (comp.state !== next.state && (comp.state === "below-range" || comp.state === "above-range" || next.state === "below-range" || next.state === "above-range")) flips++;
      P = Pn;
      comp = next;
    }
  }
  return { measuredLvr: measured / paths, formulaLvr: formula / paths, ratio: measured / formula, outOfRangeFraction: outSteps / (paths * steps), paths, flips: flips / paths };
}
