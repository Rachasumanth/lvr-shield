import type { NextRequest } from "next/server";
import { buildSnapshot, DEFAULT_HORIZON_DAYS } from "@/lib/board";
import { cached } from "@/lib/cache";
import { TTL } from "@/lib/config";
import { BadRequest, handle, json, num, poolOr404 } from "@/lib/http";

export const maxDuration = 60;

export async function GET(req: NextRequest, ctx: { params: Promise<{ address: string }> }) {
  try {
    const { address } = await ctx.params;
    const cfg = poolOr404(address);
    const q = req.nextUrl.searchParams;
    const lo = q.get("lo");
    const hi = q.get("hi");
    const horizonDays = q.get("horizon") ? num(q.get("horizon"), "horizon", { min: 1, max: 90 }) : DEFAULT_HORIZON_DAYS;
    let range: { lo: number; hi: number } | undefined;
    if (lo !== null || hi !== null) {
      const l = num(lo, "lo", { min: 0 });
      const h = num(hi, "hi", { min: 0 });
      if (!(h > l)) throw new BadRequest("hi must be greater than lo");
      range = { lo: l, hi: h };
    }
    const key = `snap:${address}:${range ? `${range.lo.toPrecision(6)}-${range.hi.toPrecision(6)}` : "default"}:${horizonDays}`;
    const snap = await cached(key, TTL.live, () => buildSnapshot(cfg, { range, horizonDays, full: true }));
    return json(snap, { cacheSeconds: 30 });
  } catch (e) {
    return handle(e);
  }
}
