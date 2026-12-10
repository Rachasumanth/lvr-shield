import type { NextRequest } from "next/server";
import { BadRequest, json } from "@/lib/http";
import { rateLimited } from "@/lib/ratelimit";
import { safeFail, simulateBase64 } from "@/lib/simulate";
import { parseStageBody, sizeOpen, stageClosePosition, stageOpenPosition, type StagedTx } from "@/lib/stage";
import { pickDemoWallet } from "@/lib/walletDemo";
import { isNative } from "@/lib/walletBalances";

export const maxDuration = 60;

// POST /api/stage/simulate
// Body is the same as /api/stage plus  mode: "wallet" (default) | "demo".
//  - wallet: rebuild the transaction server-side with `owner` as fee payer and simulate it (read-only RPC simulateTransaction).
//  - demo:   same transaction, but the fee payer is a real funded public wallet found from chain data (open-position only).
// The client never supplies transaction bytes: we always rebuild. Nothing is signed or sent here.
export async function POST(req: NextRequest) {
  const limited = rateLimited(req);
  if (limited) return limited;
  try {
    if (Number(req.headers.get("content-length") ?? 0) > 4096) return json({ error: "Request body too large" }, { status: 413 });
    const body = await req.json().catch(() => null);
    const mode = body && typeof body === "object" && (body as Record<string, unknown>).mode === "demo" ? "demo" : "wallet";
    if (body && typeof body === "object" && "mode" in body && !["wallet", "demo"].includes(String((body as Record<string, unknown>).mode))) throw new BadRequest('mode must be "wallet" or "demo"');
    const r = parseStageBody(body, { ownerOptional: mode === "demo" });

    let staged: StagedTx;
    let demo: { address: string; lamports: string; baseRaw: string; quoteRaw: string } | null = null;
    if (r.action === "open") {
      const sized = await sizeOpen(r.cfg, r.range, r.deposit);
      let owner = r.owner;
      if (mode === "demo") {
        const nativeAmt = (isNative(r.cfg.base) ? sized.baseRaw : 0n) + (isNative(r.cfg.quote) ? sized.quoteRaw : 0n);
        // 0.05 SOL on top covers fees, rent and the SDK's account creations for the demo wallet.
        const w = await pickDemoWallet(r.cfg, { baseRaw: sized.baseRaw, quoteRaw: sized.quoteRaw, lamports: nativeAmt + 50_000_000n });
        owner = w.address;
        demo = w;
      }
      staged = await stageOpenPosition(r.cfg, owner as string, r.range, r.deposit, r.slippageBps, sized);
    } else {
      if (mode === "demo") throw new BadRequest("Demo mode is only available for open-position: closing needs a position owned by the fee payer.");
      staged = await stageClosePosition(r.positionMint, r.owner, r.slippageBps);
    }
    const simulation = await simulateBase64(staged.base64Unsigned, staged.decoded);
    const { base64Unsigned, ...rest } = staged;
    return json({
      mode,
      simulatedAs: staged.feePayer,
      readOnly: true,
      // Demo transactions are never returned in signable form: they belong to someone else's wallet.
      tx: mode === "demo" ? { ...rest, base64Unsigned: null } : { ...rest, base64Unsigned },
      demoWallet: demo,
      simulation,
    });
  } catch (e) {
    return safeFail(e);
  }
}
