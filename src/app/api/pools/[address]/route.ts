import type { NextRequest } from "next/server";
import { poolResponse } from "@/lib/modelApi";

export const maxDuration = 60;

// Pool snapshot. Custom ?lo=&hi=&horizon= are quantized and rate limited (see src/lib/modelApi.ts).
export async function GET(req: NextRequest, ctx: { params: Promise<{ address: string }> }) {
  const { address } = await ctx.params;
  return poolResponse(req, address, req.nextUrl.searchParams);
}
