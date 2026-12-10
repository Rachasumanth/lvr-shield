import type { NextRequest } from "next/server";
import { BadRequest, handle, json, num, poolOr404, pubkey } from "@/lib/http";
import { stageClosePosition, stageOpenPosition } from "@/lib/stage";

export const maxDuration = 60;

// Transaction STAGING. Returns an unsigned transaction. Never signs with a user key and never sends.
// Body: { action: "open", address, owner, lo, hi, depositToken: "base"|"quote", amount, slippageBps? }
//    or { action: "close", owner, positionMint, slippageBps? }
export async function POST(req: NextRequest) {
  try {
    const b = (await req.json()) as Record<string, unknown>;
    const owner = pubkey(b.owner, "owner");
    const slippageBps = b.slippageBps === undefined ? 100 : num(b.slippageBps, "slippageBps", { min: 1, max: 1000 });
    if (b.action === "open") {
      const cfg = poolOr404(String(b.address));
      const lo = num(b.lo, "lo", { min: 0 });
      const hi = num(b.hi, "hi", { min: 0 });
      if (!(hi > lo)) throw new BadRequest("hi must be greater than lo");
      const token = b.depositToken === "base" || b.depositToken === "quote" ? b.depositToken : null;
      if (!token) throw new BadRequest('depositToken must be "base" or "quote"');
      const amount = num(b.amount, "amount", { min: 0 });
      if (!(amount > 0)) throw new BadRequest("amount must be > 0");
      return json(await stageOpenPosition(cfg, owner, { lo, hi }, { token, amount }, slippageBps));
    }
    if (b.action === "close") {
      return json(await stageClosePosition(pubkey(b.positionMint, "positionMint"), owner, slippageBps));
    }
    throw new BadRequest('action must be "open" or "close"');
  } catch (e) {
    return handle(e);
  }
}
