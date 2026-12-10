import { describe, expect, it } from "vitest";
import { canSend, formatSol, formatUnitsUp, shortAddr, toGuardBalances, type GuardInput, type Requirements } from "../src/lib/walletGuard";

const W = "3csuXZKah5rgpb8RiwX9XfjrMxcp3u1K9mBdCwL51spj";
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TSLAX = "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB";

// SOL/USDC: up to 1.5 SOL and 101 USDC, plus 0.01 SOL overhead.
const reqSolUsdc: Requirements = {
  kind: "open-position",
  lamportsOverhead: "10010000",
  tokens: [
    { mint: SOL, symbol: "SOL", decimals: 9, maxRaw: "1500000000", native: true },
    { mint: USDC, symbol: "USDC", decimals: 6, maxRaw: "101000000", native: false },
  ],
};
const okSim = { ok: true, mode: "wallet" as const, owner: W, message: null, paramsKey: "k" };
const base = (o: Partial<GuardInput> = {}): GuardInput => ({
  walletAddress: W,
  signSupported: true,
  balances: { lamports: "2000000000", tokens: { [USDC]: "200000000" } },
  requirements: reqSolUsdc,
  simulation: okSim,
  paramsKey: "k",
  ...o,
});

describe("canSend guard", () => {
  it("passes only when wallet, simulation, params and balances all line up", () => {
    expect(canSend(base())).toEqual({ ok: true, reasons: [] });
  });
  it("no wallet connected -> disabled", () => {
    const r = canSend(base({ walletAddress: null }));
    expect(r.ok).toBe(false);
    expect(r.reasons[0]).toMatch(/Connect a wallet/);
  });
  it("wallet without sign-and-send support", () => {
    expect(canSend(base({ signSupported: false })).reasons.join()).toMatch(/does not support sign-and-send/);
  });
  it("no simulation yet", () => {
    expect(canSend(base({ simulation: null })).reasons.join()).toMatch(/Simulate the transaction as your wallet first/);
  });
  it("demo-wallet simulations never unlock sending", () => {
    const r = canSend(base({ simulation: { ...okSim, mode: "demo", owner: "Fund3dWa11etFund3dWa11etFund3dWa11etFund3dWa1" } }));
    expect(r.ok).toBe(false);
    expect(r.reasons.join()).toMatch(/not run as your connected wallet/);
  });
  it("a simulation for a different address does not count", () => {
    expect(canSend(base({ simulation: { ...okSim, owner: "11111111111111111111111111111112" } })).ok).toBe(false);
  });
  it("changed inputs invalidate the simulation", () => {
    expect(canSend(base({ paramsKey: "other" })).reasons.join()).toMatch(/Inputs changed/);
  });
  it("failed simulation shows its message", () => {
    const r = canSend(base({ simulation: { ...okSim, ok: false, message: "Insufficient funds: fee payer holds no SOL" } }));
    expect(r.ok).toBe(false);
    expect(r.reasons.join()).toMatch(/Simulation failed: Insufficient funds/);
  });
  it("lists the exact SOL shortfall, including a native-SOL deposit", () => {
    // needs 1.5 + 0.01001 = 1.51001 SOL; has 1.46 -> 0.05001 more
    const r = canSend(base({ balances: { lamports: "1460000000", tokens: { [USDC]: "200000000" } } }));
    expect(r.ok).toBe(false);
    expect(r.reasons).toEqual(["Needs 0.05001 SOL more."]);
  });
  it("reports a missing token balance and a partial one", () => {
    expect(canSend(base({ balances: { lamports: "2000000000", tokens: {} } })).reasons).toEqual(["No USDC balance (needs up to 101 USDC)."]);
    expect(canSend(base({ balances: { lamports: "2000000000", tokens: { [USDC]: "100000000" } } })).reasons).toEqual(["Needs 1 USDC more."]);
  });
  it("an empty wallet gets every reason at once", () => {
    const r = canSend(base({ balances: { lamports: "0", tokens: {} }, simulation: { ...okSim, ok: false, message: "Insufficient funds: fee payer holds no SOL" } }));
    expect(r.ok).toBe(false);
    expect(r.reasons.length).toBe(3);
    expect(r.reasons.join("|")).toMatch(/No SOL balance/);
    expect(r.reasons.join("|")).toMatch(/No USDC balance/);
  });
  it("token/token pool (no native SOL) only needs overhead SOL", () => {
    const req: Requirements = { kind: "open-position", lamportsOverhead: "10010000", tokens: [{ mint: TSLAX, symbol: "TSLAx", decimals: 8, maxRaw: "26193732", native: false }, reqSolUsdc.tokens[1]] };
    const ok = canSend(base({ requirements: req, balances: { lamports: "20000000", tokens: { [TSLAX]: "30000000", [USDC]: "101000000" } } }));
    expect(ok.ok).toBe(true);
    const short = canSend(base({ requirements: req, balances: { lamports: "5000000", tokens: { [TSLAX]: "30000000", [USDC]: "101000000" } } }));
    expect(short.reasons).toEqual(["Needs 0.00501 SOL more."]);
  });
  it("close position needs only SOL", () => {
    const req: Requirements = { kind: "close-position", lamportsOverhead: "5005000", tokens: [] };
    expect(canSend(base({ requirements: req, balances: { lamports: "6000000", tokens: {} } })).ok).toBe(true);
    expect(canSend(base({ requirements: req, balances: { lamports: "1000000", tokens: {} } })).reasons).toEqual(["Needs 0.004005 SOL more."]);
  });
  it("balances not loaded -> blocked", () => {
    expect(canSend(base({ balances: null })).reasons.join()).toMatch(/balances are not loaded/);
  });
});

describe("formatting helpers", () => {
  it("rounds shortfalls up so they never understate", () => {
    expect(formatUnitsUp(1n, 9, 6)).toBe("0.000001");
    expect(formatUnitsUp(1_500_000_001n, 9, 6)).toBe("1.500001");
    expect(formatUnitsUp(101_000_000n, 6)).toBe("101");
    expect(formatSol(50_010_000n)).toBe("0.05001");
  });
  it("shortens addresses and converts the balances response", () => {
    expect(shortAddr(W)).toBe("3csu…jpj".replace("jpj", W.slice(-4)));
    expect(toGuardBalances({ lamports: "5", tokens: [{ mint: USDC, raw: "7" }] })).toEqual({ lamports: "5", tokens: { [USDC]: "7" } });
  });
});
