import type { NextRequest } from "next/server";
import { buildPlan, DEFAULT_HORIZON_DAYS } from "@/lib/board";
import { cached } from "@/lib/cache";
import { TTL } from "@/lib/config";
import { BadRequest, handle, json, num, poolOr404 } from "@/lib/http";

export const maxDuration = 60;

// Stress planner. Body: { address, lo, hi, horizonDays? }  (lo/hi are prices in quote per base)
export async function POST(req: NextRequest) {
  try {
    const b = (await req.json()) as Record<string, unknown>;
    const cfg = poolOr404(String(b.address));
    const lo = num(b.lo, "lo", { min: 0 });
    const hi = num(b.hi, "hi", { min: 0 });
    if (!(hi > lo)) throw new BadRequest("hi must be greater than lo");
    const horizonDays = b.horizonDays === undefined ? DEFAULT_HORIZON_DAYS : num(b.horizonDays, "horizonDays", { min: 1, max: 90 });
    const key = `plan:${cfg.address}:${lo.toPrecision(6)}:${hi.toPrecision(6)}:${horizonDays}`;
    const out = await cached(key, TTL.live, () => buildPlan(cfg, { lo, hi }, horizonDays));
    return json({ asOf: new Date().toISOString(), label: "MODEL ESTIMATE", range: out.snapshot.model.range, horizonDays, baselineYield: out.snapshot.model.yield, rows: out.rows }, { cacheSeconds: 0 });
  } catch (e) {
    return handle(e);
  }
}
