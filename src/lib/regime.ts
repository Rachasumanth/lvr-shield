// US equity market regime from a timestamp only (no external TradFi API).
// Regular session: Mon-Fri 09:30-16:00 America/New_York (DST-aware via Intl).
// Exchange holidays are not modelled: they land in "off-hours" only if the caller supplies them; documented limitation.
export type Regime = "us-market-hours" | "off-hours" | "weekend";

const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

const memo = new Map<number, Regime>(); // regime only changes on minute boundaries; Intl formatting is slow, so memoize per minute
export function usRegime(tsMs: number): Regime {
  const key = Math.floor(tsMs / 60_000);
  const hit = memo.get(key);
  if (hit) return hit;
  const r = computeRegime(tsMs);
  if (memo.size > 50_000) memo.clear();
  memo.set(key, r);
  return r;
}

function computeRegime(tsMs: number): Regime {
  const parts = fmt.formatToParts(new Date(tsMs));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const wd = get("weekday");
  if (wd === "Sat" || wd === "Sun") return "weekend";
  const mins = Number(get("hour")) * 60 + Number(get("minute"));
  return mins >= 9 * 60 + 30 && mins < 16 * 60 ? "us-market-hours" : "off-hours";
}

/** Interval classes of one return: wholly inside one regime, straddling a market open/close, or crossing a weekday/weekend midnight. */
export type IntervalRegime = Regime | "open-close-transition" | "mixed";

/**
 * Regime of the return over (aSec, bSec] (unix seconds). A price at instant t is the close of the candle ending at t, so the interval covers the half-open span
 * [a, b): its regime at the left end is regime(a) and at the right end regime(b - 1 s). Examples (ET): 09:00 -> 09:30 is wholly off-hours (the 09:30 print is still
 * the pre-open close), 09:30 -> 10:00 is wholly market hours, 09:05 -> 09:35 and 15:45 -> 16:15 STRADDLE the open / close and are "open-close-transition".
 * Weekday off-hours <-> weekend (midnight Friday/Saturday) crossings are "mixed": they belong to no single regime and are not a market open or close.
 */
export function intervalRegime(aSec: number, bSec: number): IntervalRegime {
  const ra = usRegime(aSec * 1000);
  const rb = usRegime((bSec - 1) * 1000);
  if (ra === rb) return ra;
  return ra === "us-market-hours" || rb === "us-market-hours" ? "open-close-transition" : "mixed";
}
