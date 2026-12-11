import type { NextRequest } from "next/server";
import { json } from "@/lib/http";
import { rateLimited } from "@/lib/ratelimit";
import { safeFail } from "@/lib/simulate";
import { validAddress } from "@/lib/stage";
import { lamportsOf } from "@/lib/walletBalances";

export const maxDuration = 30;

// GET /api/positions/sol?owner=<wallet>
// SOL balance only (same response shape as /api/balances with no tokens): closing a position needs SOL for fees and for rent of new token accounts,
// and works for positions in any pool, curated or not, which /api/balances (curated pools only) cannot serve.
export async function GET(req: NextRequest) {
  const limited = rateLimited(req);
  if (limited) return limited;
  try {
    const owner = validAddress(req.nextUrl.searchParams.get("owner"), "owner");
    return json({ owner, pool: null, lamports: (await lamportsOf(owner)).toString(), tokens: [] });
  } catch (e) {
    return safeFail(e);
  }
}
