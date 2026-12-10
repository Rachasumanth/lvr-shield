import { json } from "@/lib/http";
import { POOLS, POOLS_GENERATED_AT } from "@/lib/pools";

export const GET = () => json({ ok: true, pools: POOLS.length, poolsVerifiedAt: POOLS_GENERATED_AT, coingeckoKeyConfigured: !!process.env.COINGECKO_API_KEY, rpcConfigured: !!process.env.SOLANA_RPC_URL });
