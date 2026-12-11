import type { NextRequest } from "next/server";
import { json } from "@/lib/http";
import { planResponse } from "@/lib/modelApi";

export const maxDuration = 60;

// Stress planner. Body: { address, lo, hi, horizonDays?, depositUsd? }  (lo/hi are prices in quote per base). Rate limited and quantized: see src/lib/modelApi.ts.
export async function POST(req: NextRequest) {
  if (Number(req.headers.get("content-length") ?? 0) > 4096) return json({ error: "Request body too large" }, { status: 413 });
  return planResponse(req, await req.json().catch(() => null));
}
