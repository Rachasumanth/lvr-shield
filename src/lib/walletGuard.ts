// Pure guard logic for "Sign & send". No I/O, safe for the browser and for unit tests.
// The guard is a UX safety net. The real authority is the user's wallet, which shows and signs the transaction itself.

export type TokenReq = { mint: string; symbol: string; decimals: number; maxRaw: string; native: boolean };
export type Requirements = {
  kind: "open-position" | "close-position";
  /** SOL needed on top of any native-SOL token deposit: network fees, rent for new accounts, buffer (lamports as string). */
  lamportsOverhead: string;
  /** Token maximums that the transaction may pull from the wallet. `native` = the pool token is SOL (wrapped from native lamports). */
  tokens: TokenReq[];
};
/** Live wallet balances. `tokens` maps mint -> raw amount (string). Native SOL pool tokens are covered by `lamports`. */
export type Balances = { lamports: string; tokens: Record<string, string> };
export type SimulationView = {
  ok: boolean; // err === null
  mode: "wallet" | "demo";
  owner: string; // the address the simulation was run as
  message: string | null; // readable error when !ok
  paramsKey: string; // identifies the exact request that was simulated
};
/** Convert the /api/balances response into the shape canSend() expects. */
export const toGuardBalances = (b: { lamports: string; tokens: { mint: string; raw: string }[] }): Balances => ({ lamports: b.lamports, tokens: Object.fromEntries(b.tokens.map((t) => [t.mint, t.raw])) });
export type GuardInput = {
  walletAddress: string | null;
  signSupported: boolean; // wallet exposes solana:signAndSendTransaction
  balances: Balances | null;
  requirements: Requirements | null;
  simulation: SimulationView | null;
  paramsKey: string; // current request parameters; must equal simulation.paramsKey
};
export type GuardResult = { ok: boolean; reasons: string[] };

const LAMPORTS = 1_000_000_000n;
const big = (s: string | undefined) => {
  try {
    return BigInt(s ?? "0");
  } catch {
    return 0n;
  }
};

/** Exact decimal string for a raw integer amount, rounded UP to `maxFrac` places so "needs X more" never understates. */
export function formatUnitsUp(raw: bigint, decimals: number, maxFrac = 6): string {
  const neg = raw < 0n;
  let v = neg ? -raw : raw;
  const frac = Math.min(maxFrac, decimals);
  const drop = BigInt(10) ** BigInt(decimals - frac);
  if (v % drop !== 0n) v = (v / drop + 1n) * drop;
  const base = BigInt(10) ** BigInt(decimals);
  const whole = v / base;
  let f = (v % base).toString().padStart(decimals, "0").slice(0, frac).replace(/0+$/, "");
  if (!f && decimals > 0 && v % base !== 0n) f = "0".repeat(frac - 1) + "1";
  return `${neg ? "-" : ""}${whole}${f ? "." + f : ""}`;
}

export const formatSol = (lamports: bigint) => formatUnitsUp(lamports, 9, 6);

/**
 * Decide whether the Sign & send button may be enabled. Every failing condition is returned, in the order a user should fix them.
 */
export function canSend(i: GuardInput): GuardResult {
  const reasons: string[] = [];
  if (!i.walletAddress) {
    reasons.push("Connect a wallet to sign. Preview-as-address transactions cannot be signed.");
    return { ok: false, reasons };
  }
  if (!i.signSupported) reasons.push("This wallet does not support sign-and-send (Wallet Standard solana:signAndSendTransaction).");
  const sim = i.simulation;
  if (!sim) reasons.push("Simulate the transaction as your wallet first.");
  else if (sim.mode !== "wallet" || sim.owner !== i.walletAddress) reasons.push("The latest simulation was not run as your connected wallet. Simulate as your wallet.");
  else if (sim.paramsKey !== i.paramsKey) reasons.push("Inputs changed since the last simulation. Simulate again.");
  else if (!sim.ok) reasons.push(`Simulation failed${sim.message ? `: ${sim.message}` : "."}`);

  if (!i.requirements) {
    if (sim) reasons.push("No transaction requirements available. Simulate again.");
  } else if (!i.balances) {
    reasons.push("Wallet balances are not loaded yet.");
  } else {
    let solNeeded = big(i.requirements.lamportsOverhead);
    const solBal = big(i.balances.lamports);
    for (const t of i.requirements.tokens) {
      if (t.native) {
        solNeeded += big(t.maxRaw);
        continue;
      }
      const need = big(t.maxRaw);
      if (need <= 0n) continue;
      const have = big(i.balances.tokens[t.mint]);
      if (have === 0n) reasons.push(`No ${t.symbol} balance (needs up to ${formatUnitsUp(need, t.decimals)} ${t.symbol}).`);
      else if (have < need) reasons.push(`Needs ${formatUnitsUp(need - have, t.decimals)} ${t.symbol} more.`);
    }
    if (solBal < solNeeded) {
      const nativeTok = i.requirements.tokens.find((t) => t.native);
      reasons.push(solBal === 0n ? `No SOL balance (needs ${formatSol(solNeeded)} SOL${nativeTok ? ` including ${nativeTok.symbol} deposit` : " for fees and rent"}).` : `Needs ${formatSol(solNeeded - solBal)} SOL more.`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

export const shortAddr = (a: string, n = 4) => (a.length > 2 * n + 1 ? `${a.slice(0, n)}…${a.slice(-n)}` : a);
export const LAMPORTS_PER_SOL = LAMPORTS;
