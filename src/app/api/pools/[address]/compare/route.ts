import { compareCache } from "@/lib/compare";
import { handle, json, poolOr404, pubkey } from "@/lib/http";
import { POOLS } from "@/lib/pools";

export const maxDuration = 60;

// Read-only: other Orca pools / fee tiers for the same token pair as a curated pool. No staging is offered for siblings.
export async function GET(_req: Request, ctx: { params: Promise<{ address: string }> }) {
  try {
    const { address } = await ctx.params;
    pubkey(address, "address");
    const cfg = poolOr404(address);
    const out = await compareCache(cfg, new Set(POOLS.map((p) => p.address)));
    return json(out, { cacheSeconds: 60 });
  } catch (e) {
    return handle(e);
  }
}
