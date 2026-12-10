// Transaction STAGING only. Builds unsigned Orca Whirlpool transactions and returns them for inspection.
// Nothing is signed by a user key and nothing is ever sent to the network (no mainnet spend by this app).
import { address, appendTransactionMessageInstructions, createNoopSigner, createSolanaRpc, createTransactionMessage, getBase64EncodedWireTransaction, pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, partiallySignTransactionMessageWithSigners, type Instruction, type TransactionSigner } from "@solana/kit";
import { closePositionInstructions, openPositionInstructionsWithTickBounds, setEnforceTokenBalanceCheck, setNativeMintWrappingStrategy } from "@orca-so/whirlpools";
import { config } from "./config";
import { fetchWhirlpool, priceFromSqrtX64 } from "./orca";
import { composition } from "./lvr";
import { orientationFor, snapRange, type RangeSpec } from "./board";
import type { PoolCfg } from "./pools";

export type StagedTx = {
  kind: "open-position" | "close-position";
  sent: false;
  network: "mainnet-beta (read-only RPC; transaction NOT sent)";
  feePayer: string;
  positionMint?: string;
  instructionCount: number;
  programs: string[];
  base64Unsigned: string;
  requiresSignatureFrom: string[];
  details: Record<string, unknown>;
  note: string;
};

const NOTE = "Staged for review only. This app never signs with a user key and never submits transactions. Sign and send from your own wallet if you choose to.";

function rpcClient() {
  return createSolanaRpc(config.rpcUrl);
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

export async function stageOpenPosition(cfg: PoolCfg, owner: string, range: RangeSpec, deposit: { token: "base" | "quote"; amount: number }, slippageBps: number): Promise<StagedTx> {
  setEnforceTokenBalanceCheck(false); // staging must work for wallets that hold nothing
  setNativeMintWrappingStrategy("ata");
  const wp = await fetchWhirlpool(cfg.address);
  const snapped = snapRange(cfg, wp, range); // ticks are in Orca (A/B) orientation already
  const o = orientationFor(cfg, wp.decimalsA, wp.decimalsB);
  const P = o.P(priceFromSqrtX64(wp.sqrtPriceX64, wp.decimalsA, wp.decimalsB));
  // Size both token maxima from the position composition at the current price (real units), +1% buffer.
  const unit = composition(1, P, snapped.lo, snapped.hi);
  const perUnit = deposit.token === "base" ? unit.base : unit.quote;
  if (!(perUnit > 0)) throw new Error(`Range is entirely ${deposit.token === "base" ? "above" : "below"} the current price: no ${deposit.token} token is needed. Deposit the other token.`);
  const ell = deposit.amount / perUnit;
  const baseReal = ell * unit.base * 1.01;
  const quoteReal = ell * unit.quote * 1.01;
  const toRaw = (real: number, dec: number) => BigInt(Math.ceil(real * 10 ** dec));
  const baseRaw = toRaw(baseReal, cfg.base.decimals);
  const quoteRaw = toRaw(quoteReal, cfg.quote.decimals);
  const param = cfg.flipped ? { tokenMaxA: quoteRaw, tokenMaxB: baseRaw } : { tokenMaxA: baseRaw, tokenMaxB: quoteRaw };
  const funder = createNoopSigner(address(owner));
  const res = await openPositionInstructionsWithTickBounds(rpcClient() as never, address(cfg.address), param, snapped.tickLower, snapped.tickUpper, { slippageToleranceBps: slippageBps, funder } as never);
  const c = await compile(res.instructions, funder);
  return {
    kind: "open-position",
    sent: false,
    network: "mainnet-beta (read-only RPC; transaction NOT sent)",
    feePayer: owner,
    positionMint: res.positionMint as string,
    instructionCount: res.instructions.length,
    programs: c.programs,
    base64Unsigned: c.base64,
    requiresSignatureFrom: c.missing,
    details: {
      pool: cfg.address,
      tickLower: snapped.tickLower,
      tickUpper: snapped.tickUpper,
      rangeLo: snapped.lo,
      rangeHi: snapped.hi,
      maxDeposit: { [cfg.base.symbol]: baseReal, [cfg.quote.symbol]: quoteReal },
      initializationCostLamports: String(res.initializationCost),
    },
    note: NOTE,
  };
}

export async function stageClosePosition(positionMint: string, owner: string, slippageBps: number): Promise<StagedTx> {
  setEnforceTokenBalanceCheck(false);
  const funder = createNoopSigner(address(owner));
  const res = await closePositionInstructions(rpcClient() as never, address(positionMint), { slippageToleranceBps: slippageBps, authority: funder } as never);
  const c = await compile(res.instructions, funder);
  return {
    kind: "close-position",
    sent: false,
    network: "mainnet-beta (read-only RPC; transaction NOT sent)",
    feePayer: owner,
    positionMint,
    instructionCount: res.instructions.length,
    programs: c.programs,
    base64Unsigned: c.base64,
    requiresSignatureFrom: c.missing,
    details: { quote: serialize(res.quote), feesQuote: serialize(res.feesQuote), rewardsQuote: serialize(res.rewardsQuote) },
    note: NOTE,
  };
}

function serialize(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
}
