import { describe, expect, it } from "vitest";
import { regimeSigma, sigmaByRegime, SECONDS_PER_YEAR } from "../src/lib/lvr";
import { intervalRegime } from "../src/lib/regime";
import { regimeYieldTable, MIN_TRANSITION_RETURNS } from "../src/lib/regimeYield";
import type { Candle } from "../src/lib/coingecko";

const ts = (iso: string) => Date.parse(iso) / 1000;
const GAP = 0.03; // +3% at the open

/**
 * 5m candles over `weeks` weeks from Monday 2026-07-13 00:00 UTC (EDT, UTC-4). The price is flat except:
 *   - the candle opening at 09:30 ET (13:30 UTC) on every weekday closes +3% higher (the market-open gap-up),
 *   - the candle opening at 02:00 ET (06:00 UTC) on every weekday closes 3% lower again (an overnight move wholly inside off-hours).
 */
function gapSeries(weeks: number): Candle[] {
  const start = ts("2026-07-13T00:00:00Z");
  const out: Candle[] = [];
  let p = 100;
  for (let t = start; t < start + weeks * 7 * 86400; t += 300) {
    const d = new Date(t * 1000);
    const wk = d.getUTCDay() >= 1 && d.getUTCDay() <= 5;
    const o = p;
    if (wk && d.getUTCHours() === 13 && d.getUTCMinutes() === 30) p *= 1 + GAP;
    if (wk && d.getUTCHours() === 6 && d.getUTCMinutes() === 0) p /= 1 + GAP;
    out.push({ t, o, h: Math.max(o, p), l: Math.min(o, p), c: p, v: 1000 });
  }
  return out;
}

describe("intervalRegime: which regime a 30-minute return belongs to (EDT dates)", () => {
  const I = (a: string, b: string) => intervalRegime(ts(a), ts(b));
  it("09:00 -> 09:30 ET is wholly off-hours and 09:30 -> 10:00 ET wholly market hours (the 09:30 print is the pre-open close)", () => {
    expect(I("2026-07-13T13:00:00Z", "2026-07-13T13:30:00Z")).toBe("off-hours");
    expect(I("2026-07-13T13:30:00Z", "2026-07-13T14:00:00Z")).toBe("us-market-hours");
  });
  it("returns that straddle 09:30 or 16:00 ET are open-close transitions", () => {
    expect(I("2026-07-13T13:05:00Z", "2026-07-13T13:35:00Z")).toBe("open-close-transition");
    expect(I("2026-07-13T13:25:00Z", "2026-07-13T13:55:00Z")).toBe("open-close-transition");
    expect(I("2026-07-13T19:45:00Z", "2026-07-13T20:15:00Z")).toBe("open-close-transition");
  });
  it("15:30 -> 16:00 ET is wholly market hours and 16:00 -> 16:30 ET wholly off-hours", () => {
    expect(I("2026-07-13T19:30:00Z", "2026-07-13T20:00:00Z")).toBe("us-market-hours");
    expect(I("2026-07-13T20:00:00Z", "2026-07-13T20:30:00Z")).toBe("off-hours");
  });
  it("weekday-night <-> weekend crossings are 'mixed' (not an open or close); the winter offset (EST) is handled", () => {
    expect(I("2026-07-18T03:45:00Z", "2026-07-18T04:15:00Z")).toBe("mixed"); // Fri 23:45 ET -> Sat 00:15 ET
    expect(I("2026-01-12T14:00:00Z", "2026-01-12T14:30:00Z")).toBe("off-hours"); // Mon 09:00 -> 09:30 EST
    expect(I("2026-01-12T14:15:00Z", "2026-01-12T14:45:00Z")).toBe("open-close-transition");
  });
});

describe("regime sigma: the open/close transition bucket", () => {
  const cs = gapSeries(3);
  const R = sigmaByRegime(cs);
  const jump2 = Math.log(1 + GAP) ** 2;

  it("collects the straddling returns (5 per open or close on the 5m grid) in their own bucket instead of dropping them", () => {
    const tr = R["open-close-transition"];
    // 15 weekday opens, 15 closes in 3 weeks; the first open is inside the data, the last close is too
    expect(tr.returns).toBe(5 * 30);
    // 5 of the 6 returns that contain each 09:30 gap straddle the open: 15 opens x 5 jumps; the sixth starts exactly at 09:30 and is market hours
    expect(tr.sumSq).toBeCloseTo(15 * 5 * jump2, 9);
    expect(Number.isFinite(tr.sigma)).toBe(true);
    expect(tr.sigma).toBeCloseTo(Math.sqrt((tr.sumSq / tr.seconds) * SECONDS_PER_YEAR), 9);
  });

  it("market-hours (wholly inside) leaves them out, 'market + transition' adds them, 'all' contains everything", () => {
    const m = R["us-market-hours"];
    const mw = R["us-market-hours+transition"];
    const all = R.all;
    expect(m.sumSq).toBeCloseTo(15 * jump2, 9); // only the return that starts exactly at 09:30 holds the gap
    expect(mw.sumSq).toBeCloseTo(m.sumSq + R["open-close-transition"].sumSq, 9);
    expect(mw.returns).toBe(m.returns + R["open-close-transition"].returns);
    expect(mw.seconds).toBeCloseTo(m.seconds + R["open-close-transition"].seconds, 6);
    expect(mw.sigma).toBeGreaterThan(m.sigma * 2);
    // the buckets are disjoint and 'all' is their union plus the weekday/weekend-midnight crossings
    const parts = m.returns + R["off-hours"].returns + R.weekend.returns + R["open-close-transition"].returns;
    expect(parts).toBeLessThan(all.returns);
    expect(all.sumSq).toBeGreaterThanOrEqual(mw.sumSq);
  });

  it("the regime rows are not changed by the larger bucket: off-hours holds the overnight move, market hours does not", () => {
    expect(R["off-hours"].sumSq).toBeGreaterThan(R["us-market-hours"].sumSq);
    expect(regimeSigma(cs, "off-or-weekend").sumSq).toBeCloseTo(R["off-hours"].sumSq + R.weekend.sumSq, 9);
  });

  it("a series without any open or close has an empty transition bucket and a NaN-free 'all'", () => {
    const sat = cs.filter((c) => c.t >= ts("2026-07-18T00:00:00Z") && c.t < ts("2026-07-20T00:00:00Z"));
    const t = regimeSigma(sat, "open-close-transition");
    expect(t.returns).toBe(0);
    expect(t.sumSq).toBe(0);
  });
});

describe("regime yield table: transition row, market sigma with and without, bias note", () => {
  const cs = gapSeries(3);
  const start = ts("2026-07-13T00:00:00Z");
  const T = regimeYieldTable(cs, { fromSec: start, toSec: start + 21 * 86400 }, { P: 100, Pa: 90, Pb: 110, L: 1e5, feeRate: 0.0004, protocolFeeRate: 1300, quoteUsd: 1 });
  const row = (k: string) => T.rows.find((r) => r.key === k)!;

  it("adds a sub row 'Open/close transitions (09:30 and 16:00 ET)' right after market hours; existing rows keep their order", () => {
    expect(T.rows.map((r) => r.key)).toEqual(["all", "us-market-hours", "open-close-transition", "off-or-weekend", "off-hours", "weekend"]);
    const r = row("open-close-transition");
    expect(r.sub).toBe(true);
    expect(r.label).toBe("Open/close transitions (09:30 and 16:00 ET)");
    expect(r.status).toBe("ok");
    expect(r.returns).toBe(150);
    expect(r.timeShare).toBeGreaterThan(0.04); // 2 boundaries x 50 min x 5 weekdays / 7 days
    expect(r.timeShare).toBeLessThan(0.06);
    expect(r.netApr).toBeCloseTo(r.feeApr - r.lvrDrag, 10);
    // the transition row's sigma carries the gap: far above the market-hours row, which only holds the one return that starts at 09:30
    expect(r.sigma).toBeGreaterThan(row("us-market-hours").sigma);
  });

  it("reports the market-hours sigma without and with the transition returns, and the share of variance they carry", () => {
    expect(T.marketSigma).not.toBeNull();
    expect(T.marketSigma!.withoutTransition).toBeCloseTo(row("us-market-hours").sigma, 12);
    expect(T.marketSigma!.withTransition).toBeGreaterThan(T.marketSigma!.withoutTransition * 2);
    expect(T.marketSigma!.deltaPct).toBeCloseTo((T.marketSigma!.withTransition / T.marketSigma!.withoutTransition - 1) * 100, 9);
    expect(T.marketSigma!.netAprWithTransition).toBeLessThan(T.marketSigma!.netAprWithoutTransition); // more sigma, more LVR, same fees
    expect(T.transition).not.toBeNull();
    expect(T.transition!.returns).toBe(150);
    expect(T.transition!.boundaries).toBe(30);
    // squared gap-sized returns: 75 straddling + 15 market-interior (starts at 09:30) + 90 off-hours (6 returns hold each overnight -3% move) = 180
    expect(T.transition!.varianceShare).toBeCloseTo(75 / 180, 9);
    expect(T.transition!.sigmaAllWith).toBeGreaterThan(T.transition!.sigmaAllWithout);
    expect(T.transition!.sigmaAllWith).toBeCloseTo(row("all").sigma, 12);
  });

  it("states the bias in a string field", () => {
    expect(T.note).toMatch(/straddles 09:30 or 16:00 ET/);
    expect(T.note).toMatch(/understate LVR/);
    expect(T.note).toMatch(/150 straddling returns \(30 opens\/closes\)/);
    expect(T.note).toMatch(/Market-hours σ is \d+% without the straddling returns and \d+% with them/);
  });

  it("marks the transition row insufficient (with a reason), not zero, when the window has too few straddling returns", () => {
    const one = regimeYieldTable(cs.slice(0, 288 * 1), { fromSec: start, toSec: start + 86400 }, { P: 100, Pa: 90, Pb: 110, L: 1e5, feeRate: 0.0004, protocolFeeRate: 1300, quoteUsd: 1 });
    const r = one.rows.find((x) => x.key === "open-close-transition")!;
    expect(r.returns).toBeLessThan(MIN_TRANSITION_RETURNS);
    expect(r.status).toBe("insufficient");
    expect(r.reason).toBeTruthy();
    expect(r.netApr).toBeNaN();
  });
});
