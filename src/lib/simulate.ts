// Server-side Solana RPC helpers and transaction simulation.
// Read-only: simulateTransaction never changes chain state, and nothing here signs or sends.
import { createSolanaRpcFromTransport, type RpcTransport } from "@solana/kit";
import { config } from "./config";
import { BadRequest, json } from "./http";
import { decodeSimulationError, decodeTransactionBase64, type DecodedError, type DecodedTransaction } from "./decode";

/** Remove anything secret-looking (RPC URL, api keys) from a message before it can reach a client or a log. */
export function scrubSecrets(msg: string): string {
  let out = msg;
  for (const secret of [config.rpcUrl, config.coingeckoKey]) if (secret && secret.length > 8) out = out.split(secret).join("***");
  const rpcKey = /api-key=([^&\s"']+)/i.exec(config.rpcUrl)?.[1];
  if (rpcKey) out = out.split(rpcKey).join("***");
  return out
    .replace(/https?:\/\/[^\s"')]*(helius|rpc)[^\s"')]*/gi, "<rpc-url>")
    .replace(/api-key=[^&\s"']+/gi, "api-key=***")
    .replace(/CG-[A-Za-z0-9]+/g, "CG-***");
}

/** Error response that never leaks keys. BadRequest -> 400, anything else -> 500 with a scrubbed message. */
export function safeFail(e: unknown) {
  if (e instanceof BadRequest) return json({ error: scrubSecrets(e.message) }, { status: 400 });
  const msg = e instanceof Error ? e.message : String(e);
  console.error("[stage]", scrubSecrets(msg).slice(0, 300));
  return json({ error: scrubSecrets(msg) }, { status: 500 });
}

// Pace outgoing RPC calls so bursts (e.g. the demo-wallet search) stay under the provider's rate limit, and retry throttled calls.
// The Helius key is shared and throttles at roughly 2-3 requests per second, so keep the pace conservative.
const gp = globalThis as unknown as { __lvrRpcNext?: number };
const PACE_MS = 330;
async function pace() {
  const now = Date.now();
  const at = Math.max(now, gp.__lvrRpcNext ?? 0);
  gp.__lvrRpcNext = at + PACE_MS;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

/** POST one JSON-RPC payload; returns the parsed JSON body. Errors never contain the RPC URL or key. */
async function postRpc(payload: unknown, label: string, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  let res: Response | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    await pace();
    try {
      res = await fetch(config.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        cache: "no-store",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new Error(`RPC request failed (${label}): ${scrubSecrets((e as Error).message)}`);
    }
    if (res.status !== 429 || attempt === 4) break;
    await new Promise((r) => setTimeout(r, 800 * (attempt + 1))); // upstream throttle: back off, then give up
  }
  if (!res || !res.ok) throw new Error(`RPC ${label} failed with HTTP ${res?.status ?? "?"}`);
  return res.json();
}

export async function rpcCall<T>(method: string, params: unknown[], timeoutMs = 20_000): Promise<T> {
  const j = (await postRpc({ jsonrpc: "2.0", id: 1, method, params }, method, timeoutMs)) as { result?: T; error?: { message?: string } };
  if (j.error) throw new Error(`RPC ${method} error: ${scrubSecrets(j.error.message ?? "unknown")}`);
  return j.result as T;
}

/** @solana/kit RPC client whose transport shares the pacing, retry and secret-scrubbing above. */
export function pacedKitRpc() {
  const transport = (async <T,>({ payload, signal }: { payload: unknown; signal?: AbortSignal }) => postRpc(payload, "request", 30_000, signal) as Promise<T>) as RpcTransport;
  return createSolanaRpcFromTransport(transport);
}

export type SimulationResult = {
  ok: boolean; // err === null
  err: DecodedError | null;
  logs: string[];
  unitsConsumed: number | null;
  accountsReferenced: number; // account keys in the transaction (static + lookup tables)
  slot: number;
  feePayer: string;
  blockhashReplaced: boolean;
};

type RpcSim = { context: { slot: number }; value: { err: unknown; logs: string[] | null; unitsConsumed?: number } };

/** simulateTransaction through the server RPC: sigVerify off, blockhash replaced, confirmed commitment, base64. */
export async function simulateBase64(b64: string, decoded: DecodedTransaction = decodeTransactionBase64(b64)): Promise<SimulationResult> {
  const r = await rpcCall<RpcSim>("simulateTransaction", [b64, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }], 30_000);
  const logs = r.value.logs ?? [];
  return {
    ok: r.value.err === null || r.value.err === undefined,
    err: decodeSimulationError(r.value.err, decoded.instructions, logs),
    logs,
    unitsConsumed: r.value.unitsConsumed ?? null,
    accountsReferenced: decoded.accountCount + decoded.lookupTableAccounts,
    slot: r.context.slot,
    feePayer: decoded.feePayer,
    blockhashReplaced: true,
  };
}
