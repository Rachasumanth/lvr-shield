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
