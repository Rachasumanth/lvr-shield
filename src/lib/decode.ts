// Decodes a serialized Solana transaction into a readable instruction list.
// Pure and offline: no RPC, no keys. Safe to unit test with a transaction built in memory.
import { createHash } from "node:crypto";
import { getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";

// ---------- Orca Whirlpool: Anchor discriminators ----------
// Anchor discriminator = sha256("global:<snake_case_name>")[0..8].
export const anchorDiscriminator = (snakeName: string): Uint8Array => new Uint8Array(createHash("sha256").update(`global:${snakeName}`).digest().subarray(0, 8));

export const WHIRLPOOL_INSTRUCTION_NAMES = [
  "close_bundled_position", "close_position", "close_position_with_token_extensions", "collect_fees", "collect_fees_v2",
  "collect_protocol_fees", "collect_protocol_fees_v2", "collect_reward", "collect_reward_v2", "decrease_liquidity",
  "decrease_liquidity_v2", "delete_position_bundle", "delete_token_badge", "idl_include", "increase_liquidity",
  "increase_liquidity_by_token_amounts_v2", "increase_liquidity_v2", "initialize_adaptive_fee_tier", "initialize_config",
  "initialize_config_extension", "initialize_dynamic_tick_array", "initialize_fee_tier", "initialize_pool", "initialize_pool_v2",
  "initialize_pool_with_adaptive_fee", "initialize_position_bundle", "initialize_position_bundle_with_metadata", "initialize_reward",
  "initialize_reward_v2", "initialize_tick_array", "initialize_token_badge", "lock_position", "migrate_repurpose_reward_authority_space",
  "open_bundled_position", "open_position", "open_position_with_metadata", "open_position_with_token_extensions", "reposition_liquidity_v2",
  "reset_position_range", "set_adaptive_fee_constants", "set_collect_protocol_fees_authority", "set_config_extension_authority",
  "set_config_feature_flag", "set_default_base_fee_rate", "set_default_fee_rate", "set_default_protocol_fee_rate",
  "set_delegated_fee_authority", "set_fee_authority", "set_fee_rate", "set_fee_rate_by_delegated_fee_authority",
  "set_initialize_pool_authority", "set_preset_adaptive_fee_constants", "set_protocol_fee_rate", "set_reward_authority",
  "set_reward_authority_by_super_authority", "set_reward_emissions", "set_reward_emissions_super_authority", "set_reward_emissions_v2",
  "set_token_badge_attribute", "set_token_badge_authority", "swap", "swap_v2", "transfer_locked_position", "two_hop_swap",
  "two_hop_swap_v2", "update_fees_and_rewards",
] as const;

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

// discriminator (hex) -> instruction name, built once at module load.
export const WHIRLPOOL_DISCRIMINATORS: ReadonlyMap<string, string> = new Map(WHIRLPOOL_INSTRUCTION_NAMES.map((n) => [hex(anchorDiscriminator(n)), n]));

export function whirlpoolInstructionName(data: Uint8Array): string | null {
  if (data.length < 8) return null;
  return WHIRLPOOL_DISCRIMINATORS.get(hex(data.subarray(0, 8))) ?? null;
}

// Account labels (index -> label) for the Orca instructions this app emits. Orders come from the Whirlpool IDL.
const V2_LIQ = { 0: "whirlpool", 4: "positionAuthority", 5: "position", 7: "tokenMintA", 8: "tokenMintB" };
const CLOSE = { 0: "positionAuthority", 1: "receiver", 2: "position", 3: "positionMint", 4: "positionTokenAccount" };
const OPEN = { 0: "funder", 1: "owner", 2: "position", 3: "positionMint", 4: "positionTokenAccount", 5: "whirlpool" };
const ACCOUNT_LABELS: Record<string, Record<number, string>> = {
  open_position: OPEN,
  open_position_with_token_extensions: OPEN,
  increase_liquidity_v2: V2_LIQ,
  increase_liquidity_by_token_amounts_v2: V2_LIQ,
  decrease_liquidity_v2: V2_LIQ,
  increase_liquidity: { 0: "whirlpool", 2: "positionAuthority", 3: "position" },
  decrease_liquidity: { 0: "whirlpool", 2: "positionAuthority", 3: "position" },
  close_position: CLOSE,
  close_position_with_token_extensions: CLOSE,
  initialize_tick_array: { 0: "whirlpool", 1: "funder", 2: "tickArray" },
  initialize_dynamic_tick_array: { 0: "whirlpool", 1: "funder", 2: "tickArray" },
  collect_fees_v2: { 0: "whirlpool", 1: "positionAuthority", 2: "position" },
  update_fees_and_rewards: { 0: "whirlpool", 1: "position" },
};

// Whirlpool custom error codes 6000.. (from the program IDL), used to explain `InstructionError ... Custom(n)`.
export const WHIRLPOOL_ERRORS = [
  "InvalidEnum", "InvalidStartTick", "TickArrayExistInPool", "TickArrayIndexOutofBounds", "InvalidTickSpacing", "ClosePositionNotEmpty",
  "DivideByZero", "NumberCastError", "NumberDownCastError", "TickNotFound", "InvalidTickIndex", "SqrtPriceOutOfBounds", "LiquidityZero",
  "LiquidityTooHigh", "LiquidityOverflow", "LiquidityUnderflow", "LiquidityNetError", "TokenMaxExceeded", "TokenMinSubceeded",
  "MissingOrInvalidDelegate", "InvalidPositionTokenAmount", "InvalidTimestampConversion", "InvalidTimestamp", "InvalidTickArraySequence",
  "InvalidTokenMintOrder", "RewardNotInitialized", "InvalidRewardIndex", "RewardVaultAmountInsufficient", "FeeRateMaxExceeded",
  "ProtocolFeeRateMaxExceeded", "MultiplicationShiftRightOverflow", "MulDivOverflow", "MulDivInvalidInput", "MultiplicationOverflow",
  "InvalidSqrtPriceLimitDirection", "ZeroTradableAmount", "AmountOutBelowMinimum", "AmountInAboveMaximum", "TickArraySequenceInvalidIndex",
  "AmountCalcOverflow", "AmountRemainingOverflow", "InvalidIntermediaryMint", "DuplicateTwoHopPool", "InvalidBundleIndex",
  "BundledPositionAlreadyOpened", "BundledPositionAlreadyClosed", "PositionBundleNotDeletable", "UnsupportedTokenMint",
  "RemainingAccountsInvalidSlice", "RemainingAccountsInsufficient", "NoExtraAccountsForTransferHook", "IntermediateTokenAmountMismatch",
  "TransferFeeCalculationError", "RemainingAccountsDuplicatedAccountsType", "FullRangeOnlyPool", "TooManySupplementalTickArrays",
  "DifferentWhirlpoolTickArrayAccount", "PartialFillError", "PositionNotLockable", "OperationNotAllowedOnLockedPosition",
  "SameTickRangeNotAllowed", "InvalidAdaptiveFeeConstants", "InvalidFeeTierIndex", "InvalidTradeEnableTimestamp", "TradeIsNotEnabled",
  "RentCalculationError", "FeatureIsNotEnabled", "PositionWithTokenExtensionsRequired", "AdaptiveFeeConstantsUnchanged",
  "PriceSlippageOutOfBounds",
];

// ---------- Known programs ----------
export const WHIRLPOOL_PROGRAM = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const KNOWN_PROGRAMS: Record<string, string> = {
  [WHIRLPOOL_PROGRAM]: "Orca Whirlpool",
  [SYSTEM_PROGRAM]: "System",
  [TOKEN_PROGRAM]: "Token",
  [TOKEN_2022_PROGRAM]: "Token-2022",
  [ATA_PROGRAM]: "Associated Token Account",
  ComputeBudget111111111111111111111111111111: "Compute Budget",
  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: "Memo",
  Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo: "Memo (v1)",
  metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s: "Metaplex Token Metadata",
  AddressLookupTab1e1111111111111111111111111: "Address Lookup Table",
  SysvarRent111111111111111111111111111111111: "Rent Sysvar",
};
export const programName = (addr: string) => KNOWN_PROGRAMS[addr] ?? null;

const SYSTEM_IX: Record<number, string> = { 0: "CreateAccount", 1: "Assign", 2: "Transfer", 3: "CreateAccountWithSeed", 8: "Allocate", 9: "AllocateWithSeed", 10: "AssignWithSeed", 11: "TransferWithSeed" };
const TOKEN_IX: Record<number, string> = { 1: "InitializeAccount", 3: "Transfer", 4: "Approve", 5: "Revoke", 6: "SetAuthority", 7: "MintTo", 8: "Burn", 9: "CloseAccount", 12: "TransferChecked", 17: "SyncNative", 18: "InitializeAccount3", 19: "InitializeMultisig2", 20: "InitializeMint2", 22: "InitializeImmutableOwner", 25: "InitializePermanentDelegate" };
const ATA_IX: Record<number, string> = { 0: "Create", 1: "CreateIdempotent", 2: "RecoverNested" };
const CB_IX: Record<number, string> = { 1: "RequestHeapFrame", 2: "SetComputeUnitLimit", 3: "SetComputeUnitPrice", 4: "SetLoadedAccountsDataSizeLimit" };

function nativeInstructionName(program: string, data: Uint8Array): string | null {
  if (program === SYSTEM_PROGRAM && data.length >= 4) return SYSTEM_IX[new DataView(data.buffer, data.byteOffset, 4).getUint32(0, true)] ?? null;
  if ((program === TOKEN_PROGRAM || program === TOKEN_2022_PROGRAM) && data.length >= 1) return TOKEN_IX[data[0]] ?? null;
  if (program === ATA_PROGRAM) return ATA_IX[data.length ? data[0] : 0] ?? "Create";
  if (program === "ComputeBudget111111111111111111111111111111" && data.length >= 1) return CB_IX[data[0]] ?? null;
  if (program === "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" || program === "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo") return "Memo";
  return null;
}

// ---------- Transaction decoding ----------
export type DecodedInstruction = {
  index: number;
  program: string; // address
  programName: string | null;
  name: string | null; // instruction name when known
  accountCount: number;
  dataBytes: number;
  keyAccounts: Record<string, string>; // label -> address (Orca instructions)
};

export type DecodedTransaction = {
  version: number | "legacy";
  feePayer: string;
  requiredSignatures: number;
  accountCount: number; // static account keys
  lookupTableAccounts: number; // accounts loaded via address lookup tables
  instructions: DecodedInstruction[];
};

export function decodeTransactionBase64(b64: string): DecodedTransaction {
  const bytes = getBase64Encoder().encode(b64) as Uint8Array;
  const tx = getTransactionDecoder().decode(bytes);
  const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const keys = msg.staticAccounts.map((a) => a as string);
  const atl = ("addressTableLookups" in msg ? (msg as { addressTableLookups?: readonly { readonlyIndexes: readonly number[]; writableIndexes: readonly number[] }[] }).addressTableLookups : undefined) ?? [];
  const lookups = atl.reduce((n, l) => n + l.readonlyIndexes.length + l.writableIndexes.length, 0);
  const instructions = msg.instructions.map((ix, index): DecodedInstruction => {
    const program = keys[ix.programAddressIndex] ?? "unknown";
    const data = new Uint8Array(ix.data ?? []);
    const idx = ix.accountIndices ?? [];
    let name: string | null;
    const keyAccounts: Record<string, string> = {};
    if (program === WHIRLPOOL_PROGRAM) {
      name = whirlpoolInstructionName(data) ?? `unknown (discriminator 0x${hex(data.subarray(0, 8))})`;
      for (const [i, label] of Object.entries(ACCOUNT_LABELS[name] ?? {})) {
        const k = idx[Number(i)];
        if (k !== undefined && keys[k]) keyAccounts[label] = keys[k];
      }
    } else name = nativeInstructionName(program, data);
    return { index, program, programName: programName(program), name, accountCount: idx.length, dataBytes: data.length, keyAccounts };
  });
  return {
    version: msg.version,
    feePayer: keys[0],
    requiredSignatures: msg.header.numSignerAccounts,
    accountCount: keys.length,
    lookupTableAccounts: lookups,
    instructions,
  };
}

// ---------- Simulation error decoding ----------
const TX_ERRORS: Record<string, string> = {
  AccountNotFound: "The fee payer account does not exist on chain (it holds no SOL).",
  InsufficientFundsForFee: "The fee payer cannot pay the network fee (not enough SOL).",
  InsufficientFundsForRent: "An account would end up below the rent-exempt minimum (not enough SOL).",
  BlockhashNotFound: "The blockhash expired or is unknown. Re-run the simulation.",
  AlreadyProcessed: "This transaction was already processed.",
  AccountInUse: "An account is locked by another transaction. Retry.",
  ProgramAccountNotFound: "A required program account was not found.",
  InvalidAccountForFee: "The fee payer holds no SOL (the account does not exist or cannot pay the network fee).",
  WouldExceedMaxBlockCostLimit: "The transaction would exceed the block compute limit.",
  MaxLoadedAccountsDataSizeExceeded: "The transaction loads too much account data.",
  InvalidAccountIndex: "The transaction references an invalid account index.",
};

const SYSTEM_ERRORS: Record<number, string> = { 0: "AccountAlreadyInUse", 1: "ResultWithNegativeLamports (insufficient SOL for the transfer or rent)", 2: "InvalidProgramId", 3: "InvalidAccountDataLength", 4: "MaxSeedLengthExceeded" };
const TOKEN_ERRORS: Record<number, string> = { 0: "NotRentExempt", 1: "InsufficientFunds (not enough tokens in the source account)", 2: "InvalidMint", 3: "MintMismatch", 4: "OwnerMismatch", 11: "AccountFrozen" };

export type DecodedError = { message: string; kind: "insufficient-funds" | "program" | "other"; raw: unknown };

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

/**
 * Turn the RPC `err` field of simulateTransaction into a readable message.
 * `instructions` (decoded) and `logs` give context: which program failed and the last program log.
 */
export function decodeSimulationError(err: unknown, instructions: DecodedInstruction[] = [], logs: string[] = []): DecodedError | null {
  if (err === null || err === undefined) return null;
  const raw = JSON.parse(json(err));
  const lastNote = [...logs].reverse().find((l) => /insufficient|failed|Error/i.test(l));
  const withNote = (m: string) => (lastNote ? `${m} Last relevant log: "${lastNote.replace(/^Program log: /, "")}"` : m);
  if (typeof raw === "string") {
    const m = TX_ERRORS[raw] ?? `Transaction error: ${raw}.`;
    const funds = /AccountNotFound|InsufficientFundsFor|InvalidAccountForFee/.test(raw);
    return { message: funds ? `Insufficient funds: ${m}` : m, kind: funds ? "insufficient-funds" : "other", raw };
  }
  const ie = raw?.InstructionError;
  if (Array.isArray(ie)) {
    const [i, detail] = ie as [number, unknown];
    const ix = instructions[i];
    const where = ix ? `instruction #${i} (${ix.programName ?? ix.program}${ix.name ? ` / ${ix.name}` : ""})` : `instruction #${i}`;
    if (typeof detail === "string") {
      const funds = detail === "InsufficientFunds";
      return { message: withNote(`${funds ? "Insufficient funds: " : ""}${where} failed: ${detail}.`), kind: funds ? "insufficient-funds" : "other", raw };
    }
    const customRaw = (detail as { Custom?: number | string } | null)?.Custom; // bigint payloads become strings after JSON round-trip
    const custom = customRaw === undefined ? undefined : Number(customRaw);
    if (custom !== undefined && Number.isFinite(custom)) {
      // A CPI into the Token / System program can bubble up as Custom(n) on the calling (Orca) instruction; the logs tell which.
      const fundsLog = logs.find((l) => /insufficient (funds|lamports)|0x1$/i.test(l) && /Error|insufficient/i.test(l));
      if (fundsLog && !(ix?.program === WHIRLPOOL_PROGRAM && custom >= 6000)) {
        return { message: `Insufficient funds: ${where} failed. Last relevant log: "${fundsLog.replace(/^Program log: /, "")}"`, kind: "insufficient-funds", raw };
      }
      if (ix?.program === WHIRLPOOL_PROGRAM && custom >= 6000) {
        const n = WHIRLPOOL_ERRORS[custom - 6000] ?? `error ${custom}`;
        return { message: `${where} failed with Whirlpool error ${custom} (${n}).`, kind: n === "TokenMaxExceeded" ? "other" : "program", raw };
      }
      if (ix?.program === SYSTEM_PROGRAM) {
        const m = SYSTEM_ERRORS[custom] ?? `custom error ${custom}`;
        const funds = custom === 1;
        return { message: withNote(`${funds ? "Insufficient funds: " : ""}${where} failed: ${m}.`), kind: funds ? "insufficient-funds" : "program", raw };
      }
      if (ix && (ix.program === TOKEN_PROGRAM || ix.program === TOKEN_2022_PROGRAM)) {
        const m = TOKEN_ERRORS[custom] ?? `custom error ${custom}`;
        const funds = custom === 1;
        return { message: withNote(`${funds ? "Insufficient funds: " : ""}${where} failed: ${m}.`), kind: funds ? "insufficient-funds" : "program", raw };
      }
      return { message: withNote(`${where} failed with custom program error ${custom}.`), kind: "program", raw };
    }
    return { message: withNote(`${where} failed: ${json(detail)}.`), kind: "other", raw };
  }
  return { message: `Transaction error: ${json(raw)}`, kind: "other", raw };
}
