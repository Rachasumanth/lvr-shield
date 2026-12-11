import type { NextRequest } from "next/server";
import { json } from "@/lib/http";
import { getPositions } from "@/lib/positionsLoad";
import { positionsResponse } from "@/lib/positionsApi";

export const maxDuration = 60;

// GET /api/positions?owner=<base58>   (POST { owner } is accepted too)
// Read-only listing of the owner's Orca Whirlpool positions (max 25), with state, token amounts, uncollected fees,
// and, for curated pools only, the [MODEL ESTIMATE] fee APR / LVR drag / net yield for each position's range.
// Same rate limit as the stage routes (shared counter, 20/min/IP). Cached 30 s per owner. Nothing is signed or sent.
export const GET = (req: NextRequest) => positionsResponse(req, req.nextUrl.searchParams.get("owner"), getPositions);

export async function POST(req: NextRequest) {
  if (Number(req.headers.get("content-length") ?? 0) > 1024) return json({ error: "Request body too large" }, { status: 413 });
  const body = (await req.json().catch(() => null)) as { owner?: unknown } | null;
  return positionsResponse(req, body && typeof body === "object" ? body.owner : undefined, getPositions);
}
