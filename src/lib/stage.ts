// Transaction STAGING. Builds unsigned Orca Whirlpool transactions (open / close position) for a given owner.
// Server code never holds a user key, never signs for the user and never sends: the owner is a noop signer, so the
// fee-payer signature slot stays empty. The user's wallet signs and sends (only when the guard passes, only on click).
import { address, appendTransactionMessageInstructions, createNoopSigner, createTransactionMessage, getBase64EncodedWireTransaction, pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, partiallySignTransactionMessageWithSigners, type Instruction, type TransactionSigner } from "@solana/kit";
import { closePositionInstructions, openPositionInstructionsWithTickBounds, setEnforceTokenBalanceCheck, setNativeMintWrappingStrategy } from "@orca-so/whirlpools";
import { pacedKitRpc } from "./simulate";
import { fetchWhirlpool, priceFromSqrtX64 } from "./orca";
import { composition } from "./lvr";
import { orientationFor, snapRange, type RangeSpec } from "./board";
import type { PoolCfg } from "./pools";
import { BadRequest, num, poolOr404, pubkey } from "./http";
import { decodeTransactionBase64, type DecodedTransaction } from "./decode";
import type { Requirements } from "./walletGuard";
import { isNative } from "./walletBalances";

export type StagedTx = {
  kind: "open-position" | "close-position";
  sent: false; // the server never sends
  network: string;
  feePayer: string;
  positionMint?: string;
  instructionCount: number;
  programs: string[];
  base64Unsigned: string;
  requiresSignatureFrom: string[];
  decoded: DecodedTransaction;
  requirements: Requirements;
  details: Record<string, unknown>;
  note: string;
};

export const NETWORK = "mainnet-beta (built and simulated server-side; the server never signs or sends)";
// Network fee per signature; the open-position tx has two signers (owner + position mint).
const FEE_LAMPORTS_PER_SIG = 5_000n;
// Headroom (0.01 SOL) for rent of the position NFT mint, position and token accounts and ATAs, which initializationCost does not include. An estimate: the simulation as the connected wallet is the authority.
const RENT_BUFFER_LAMPORTS = 10_000_000n;
// Closing may have to create up to two token accounts (and the wallet pays rent for them).
const CLOSE_OVERHEAD_LAMPORTS = 5_000_000n;

const NOTE = "Built server-side and unsigned. We never custody keys: signing and sending happen only in your wallet, only when you click, and only when the guard passes.";

function rpcClient() {
  return pacedKitRpc(); // shared pacing / 429 retry / secret scrubbing
}

async function compile(ixs: readonly Instruction[], payer: TransactionSigner) {
  const rpc = rpcClient();
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  // Signs only with signers embedded in the instructions (e.g. the single-use position mint keypair); the user's noop signer stays unsigned.
  const tx = await partiallySignTransactionMessageWithSigners(msg);
  const missing = Object.entries(tx.signatures).filter(([, s]) => s === null).map(([k]) => k);
  return { base64: getBase64EncodedWireTransaction(tx), missing, programs: [...new Set(ixs.map((i) => i.programAddress as string))] };
}

export type OpenSizing = {
  snapped: ReturnType<typeof snapRange>;
  baseReal: number;
  quoteReal: number;
  baseRaw: bigint;
  quoteRaw: bigint;
};

/** Owner-independent sizing: snapped ticks and the token maximums for a deposit. Cheap (one cached pool read). */
export async function sizeOpen(cfg: PoolCfg, range: RangeSpec, deposit: { token: "base" | "quote"; amount: number }): Promise<OpenSizing> {
  const wp = await fetchWhirlpool(cfg.address);
  const snapped = snapRange(cfg, wp, range); // ticks are in Orca (A/B) orientation already
  const o = orientationFor(cfg, wp.decimalsA, wp.decimalsB);
  const P = o.P(priceFromSqrtX64(wp.sqrtPriceX64, wp.decimalsA, wp.decimalsB));
  // Size both token maxima from the position composition at the current price (real units), +1% buffer.
  const unit = composition(1, P, snapped.lo, snapped.hi);
  const perUnit = deposit.token === "base" ? unit.base : unit.quote;
  if (!(perUnit > 0)) throw new BadRequest(`Range is entirely ${deposit.token === "base" ? "above" : "below"} the current price: no ${deposit.token} token is needed. Deposit the other token.`);
  const ell = deposit.amount / perUnit;
  const baseReal = ell * unit.base * 1.01;
  const quoteReal = ell * unit.quote * 1.01;
  const toRaw = (real: number, dec: number) => BigInt(Math.ceil(real * 10 ** dec));
  return { snapped, baseReal, quoteReal, baseRaw: toRaw(baseReal, cfg.base.decimals), quoteRaw: toRaw(quoteReal, cfg.quote.decimals) };
}

export async function stageOpenPosition(cfg: PoolCfg, owner: string, range: RangeSpec, deposit: { token: "base" | "quote"; amount: number }, slippageBps: number, sized?: OpenSizing): Promise<StagedTx> {
  setEnforceTokenBalanceCheck(false); // staging must work for wallets that hold nothing (simulation then reports that honestly)
  setNativeMintWrappingStrategy("ata");
  const { snapped, baseReal, quoteReal, baseRaw, quoteRaw } = sized ?? (await sizeOpen(cfg, range, deposit));
  const param = cfg.flipped ? { tokenMaxA: quoteRaw, tokenMaxB: baseRaw } : { tokenMaxA: baseRaw, tokenMaxB: quoteRaw };
  const funder = createNoopSigner(address(owner));
  const res = await openPositionInstructionsWithTickBounds(rpcClient() as never, address(cfg.address), param, snapped.tickLower, snapped.tickUpper, { slippageToleranceBps: slippageBps, funder } as never);
  const c = await compile(res.instructions, funder);
  const overhead = BigInt(res.initializationCost) + 2n * FEE_LAMPORTS_PER_SIG + RENT_BUFFER_LAMPORTS;
  return {
    kind: "open-position",
    sent: false,
    network: NETWORK,
    feePayer: owner,
    positionMint: res.positionMint as string,
    instructionCount: res.instructions.length,
    programs: c.programs,
    base64Unsigned: c.base64,
    requiresSignatureFrom: c.missing,
    decoded: decodeTransactionBase64(c.base64),
    requirements: {
      kind: "open-position",
      lamportsOverhead: overhead.toString(),
      tokens: [
        { mint: cfg.base.mint, symbol: cfg.base.symbol, decimals: cfg.base.decimals, maxRaw: baseRaw.toString(), native: isNative(cfg.base) },
        { mint: cfg.quote.mint, symbol: cfg.quote.symbol, decimals: cfg.quote.decimals, maxRaw: quoteRaw.toString(), native: isNative(cfg.quote) },
      ],
    },
    details: {
      pool: cfg.address,
      tickLower: snapped.tickLower,
      tickUpper: snapped.tickUpper,
      rangeLo: snapped.lo,
      rangeHi: snapped.hi,
      maxDeposit: { [cfg.base.symbol]: baseReal, [cfg.quote.symbol]: quoteReal },
      slippageBps,
      initializationCostLamports: String(res.initializationCost),
    },
    note: NOTE,
  };
}

export async function stageClosePosition(positionMint: string, owner: string, slippageBps: number): Promise<StagedTx> {
  setEnforceTokenBalanceCheck(false);
  const funder = createNoopSigner(address(owner));
  let res: Awaited<ReturnType<typeof closePositionInstructions>>;
  try {
    res = await closePositionInstructions(rpcClient() as never, address(positionMint), { slippageToleranceBps: slippageBps, authority: funder } as never);
  } catch (e) {
    // The SDK fails with "Account not found" when the mint has no Whirlpool position PDA.
    if (/not found|does not exist|Invalid account/i.test((e as Error).message)) throw new BadRequest("positionMint is not an Orca Whirlpool position NFT mint (no position account exists for it)");
    throw e;
  }
  const c = await compile(res.instructions, funder);
  return {
    kind: "close-position",
    sent: false,
    network: NETWORK,
    feePayer: owner,
    positionMint,
    instructionCount: res.instructions.length,
    programs: c.programs,
    base64Unsigned: c.base64,
    requiresSignatureFrom: c.missing,
    decoded: decodeTransactionBase64(c.base64),
    requirements: { kind: "close-position", lamportsOverhead: (CLOSE_OVERHEAD_LAMPORTS + FEE_LAMPORTS_PER_SIG).toString(), tokens: [] },
    details: { quote: serialize(res.quote), feesQuote: serialize(res.feesQuote), rewardsQuote: serialize(res.rewardsQuote) },
    note: NOTE,
  };
}

function serialize(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
}

// ---------- Request parsing (validation at the route boundary) ----------
export type StageRequest =
  | { action: "open"; cfg: PoolCfg; owner: string | null; range: RangeSpec; deposit: { token: "base" | "quote"; amount: number }; slippageBps: number }
  | { action: "close"; owner: string; positionMint: string; slippageBps: number };

/** A base58 string that decodes to a valid 32-byte Solana address. */
export function validAddress(v: unknown, name: string): string {
  const s = pubkey(v, name);
  try {
    address(s);
  } catch {
    throw new BadRequest(`${name} is not a valid Solana address`);
  }
  return s;
}

export function parseStageBody(b: unknown, opts: { ownerOptional?: boolean } = {}): StageRequest {
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new BadRequest("JSON body must be an object");
  const o = b as Record<string, unknown>;
  const slippageBps = o.slippageBps === undefined ? 100 : num(o.slippageBps, "slippageBps", { min: 1, max: 1000 });
  if (o.action === "open") {
    const cfg = poolOr404(String(o.address));
    const lo = num(o.lo, "lo", { min: 0 });
    const hi = num(o.hi, "hi", { min: 0 });
    if (!(hi > lo)) throw new BadRequest("hi must be greater than lo");
    const token = o.depositToken === "base" || o.depositToken === "quote" ? o.depositToken : null;
    if (!token) throw new BadRequest('depositToken must be "base" or "quote"');
    const amount = num(o.amount, "amount", { min: 0, max: 1e12 });
    if (!(amount > 0)) throw new BadRequest("amount must be > 0");
    const owner = opts.ownerOptional && (o.owner === undefined || o.owner === null || o.owner === "") ? null : validAddress(o.owner, "owner");
    return { action: "open", cfg, owner, range: { lo, hi }, deposit: { token, amount }, slippageBps };
  }
  if (o.action === "close") return { action: "close", owner: validAddress(o.owner, "owner"), positionMint: validAddress(o.positionMint, "positionMint"), slippageBps };
  throw new BadRequest('action must be "open" or "close"');
}
