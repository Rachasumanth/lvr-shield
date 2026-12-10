import type { NextRequest } from "next/server";
import { json, poolOr404 } from "@/lib/http";
import { rateLimited } from "@/lib/ratelimit";
import { safeFail } from "@/lib/simulate";
import { validAddress } from "@/lib/stage";
import { poolBalances } from "@/lib/walletBalances";

export const maxDuration = 30;

// GET /api/balances?owner=<wallet>&pool=<curated pool address>
// Read-only: SOL lamports plus the pool's two token balances, read through the server RPC.
export async function GET(req: NextRequest) {
  const limited = rateLimited(req);
  if (limited) return limited;
  try {
    const q = req.nextUrl.searchParams;
    const owner = validAddress(q.get("owner"), "owner");
    const cfg = poolOr404(String(q.get("pool")));
    return json(await poolBalances(owner, cfg));
  } catch (e) {
    return safeFail(e);
  }
}
