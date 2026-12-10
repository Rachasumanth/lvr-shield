import type { NextRequest } from "next/server";
import { json } from "@/lib/http";
import { rateLimited } from "@/lib/ratelimit";
import { safeFail } from "@/lib/simulate";
import { parseStageBody, stageClosePosition, stageOpenPosition } from "@/lib/stage";

export const maxDuration = 60;

// Builds an UNSIGNED transaction for review. The server never signs for a user and never sends.
// Body: { action: "open", address, owner, lo, hi, depositToken: "base"|"quote", amount, slippageBps? }
//    or { action: "close", owner, positionMint, slippageBps? }
export async function POST(req: NextRequest) {
  const limited = rateLimited(req);
  if (limited) return limited;
  try {
    if (Number(req.headers.get("content-length") ?? 0) > 4096) return json({ error: "Request body too large" }, { status: 413 });
    const r = parseStageBody(await req.json().catch(() => null));
    if (r.action === "open") return json(await stageOpenPosition(r.cfg, r.owner as string, r.range, r.deposit, r.slippageBps));
    return json(await stageClosePosition(r.positionMint, r.owner, r.slippageBps));
  } catch (e) {
    return safeFail(e);
  }
}
