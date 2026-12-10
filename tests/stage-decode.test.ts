import { describe, expect, it } from "vitest";
import { AccountRole, address, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, getBase64EncodedWireTransaction, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, type Instruction } from "@solana/kit";
import { WhirlpoolInstruction, identifyWhirlpoolInstruction } from "@orca-so/whirlpools-client";
import { anchorDiscriminator, decodeSimulationError, decodeTransactionBase64, whirlpoolInstructionName, WHIRLPOOL_DISCRIMINATORS, WHIRLPOOL_INSTRUCTION_NAMES, WHIRLPOOL_PROGRAM } from "../src/lib/decode";

const camel = (s: string) => s.replace(/(^|_)([a-z0-9])/g, (_m, _u, c: string) => c.toUpperCase());

describe("Anchor discriminator derivation", () => {
  it("open_position = sha256('global:open_position')[0..8] (known value)", () => {
    expect([...anchorDiscriminator("open_position")]).toEqual([135, 128, 47, 77, 15, 152, 240, 49]);
  });
  it("is 8 bytes and differs between names", () => {
    expect(anchorDiscriminator("open_position")).toHaveLength(8);
    expect(anchorDiscriminator("open_position_with_metadata")).not.toEqual(anchorDiscriminator("open_position"));
  });
  it("every name in our list matches the Orca client's own instruction identifier (no collisions, no typos)", () => {
    expect(WHIRLPOOL_DISCRIMINATORS.size).toBe(WHIRLPOOL_INSTRUCTION_NAMES.length);
    for (const name of WHIRLPOOL_INSTRUCTION_NAMES) {
      const id = identifyWhirlpoolInstruction({ data: anchorDiscriminator(name) });
      expect(WhirlpoolInstruction[id], name).toBe(camel(name));
    }
  });
  it("maps the instructions this app emits", () => {
    for (const n of ["open_position", "open_position_with_metadata", "open_position_with_token_extensions", "increase_liquidity", "increase_liquidity_v2", "increase_liquidity_by_token_amounts_v2", "initialize_tick_array", "close_position_with_token_extensions", "decrease_liquidity_v2"]) {
      expect(whirlpoolInstructionName(anchorDiscriminator(n))).toBe(n);
    }
    expect(whirlpoolInstructionName(new Uint8Array(8))).toBeNull();
    expect(whirlpoolInstructionName(new Uint8Array(3))).toBeNull();
  });
});

const PAYER = address("3csuXZKah5rgpb8RiwX9XfjrMxcp3u1K9mBdCwL51spj");
const POOL = address("Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE");
const POSMINT = address("2ZaXHsTh7CiGuJnnLBeTmuX1rUj6fh5KLjJfTsDsryap");
const POSITION = address("HujbvzAHCoxUX4LpbRMTCFBua7AeJKtqMau483jPgYpj");
const UNKNOWN_PROGRAM = address("Stake11111111111111111111111111111111111111");

function buildFixture(): string {
  const w = (a: ReturnType<typeof address>) => ({ address: a, role: AccountRole.WRITABLE });
  const ixs: Instruction[] = [
    { programAddress: address("ComputeBudget111111111111111111111111111111"), data: new Uint8Array([2, 0x40, 0x0d, 0x03, 0x00]) },
    { programAddress: address("11111111111111111111111111111111"), accounts: [{ address: PAYER, role: AccountRole.WRITABLE_SIGNER }, w(POOL)], data: new Uint8Array([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]) },
    {
      programAddress: address(WHIRLPOOL_PROGRAM),
      accounts: [{ address: PAYER, role: AccountRole.WRITABLE_SIGNER }, { address: PAYER, role: AccountRole.READONLY }, w(POSITION), w(POSMINT), w(POSITION), w(POOL)],
      data: new Uint8Array([...anchorDiscriminator("open_position_with_token_extensions"), 1, 2, 3]),
    },
    { programAddress: address(WHIRLPOOL_PROGRAM), accounts: [w(POOL), w(POSITION)], data: anchorDiscriminator("increase_liquidity_by_token_amounts_v2") },
    { programAddress: UNKNOWN_PROGRAM, accounts: [w(POOL)], data: new Uint8Array([9]) },
  ];
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(PAYER, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqx2sCpN" as never, lastValidBlockHeight: 1n }, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  return getBase64EncodedWireTransaction(compileTransaction(msg));
}

describe("transaction decoder (offline fixture)", () => {
  const d = decodeTransactionBase64(buildFixture());
  it("reports version, fee payer and instruction count", () => {
    expect(d.version).toBe(0);
    expect(d.feePayer).toBe(PAYER);
    expect(d.instructions).toHaveLength(5);
    expect(d.lookupTableAccounts).toBe(0);
  });
  it("names known programs and instructions", () => {
    expect(d.instructions[0]).toMatchObject({ programName: "Compute Budget", name: "SetComputeUnitLimit" });
    expect(d.instructions[1]).toMatchObject({ programName: "System", name: "Transfer", accountCount: 2 });
    expect(d.instructions[2]).toMatchObject({ programName: "Orca Whirlpool", name: "open_position_with_token_extensions", accountCount: 6 });
    expect(d.instructions[3]).toMatchObject({ programName: "Orca Whirlpool", name: "increase_liquidity_by_token_amounts_v2" });
  });
  it("labels key Orca accounts (pool, position, position mint)", () => {
    expect(d.instructions[2].keyAccounts).toMatchObject({ funder: PAYER, position: POSITION, positionMint: POSMINT, whirlpool: POOL });
  });
  it("shows the address for unknown programs", () => {
    expect(d.instructions[4].programName).toBeNull();
    expect(d.instructions[4].program).toBe(UNKNOWN_PROGRAM);
    expect(d.instructions[4].name).toBeNull();
  });
});

describe("simulation error decoding", () => {
  const ixs = decodeTransactionBase64(buildFixture()).instructions;
  it("null error -> null", () => expect(decodeSimulationError(null)).toBeNull());
  it("an empty fee payer is reported as insufficient funds", () => {
    const e = decodeSimulationError("InvalidAccountForFee", ixs, []);
    expect(e?.kind).toBe("insufficient-funds");
    expect(e?.message).toMatch(/no SOL/);
    expect(decodeSimulationError("AccountNotFound")?.kind).toBe("insufficient-funds");
  });
  it("Orca custom error codes get their name", () => {
    const e = decodeSimulationError({ InstructionError: [2, { Custom: 6017 }] }, ixs, []);
    expect(e?.message).toMatch(/TokenMaxExceeded/);
    expect(e?.message).toMatch(/open_position_with_token_extensions/);
  });
  it("a token CPI shortfall surfaces as insufficient funds via the logs", () => {
    const e = decodeSimulationError({ InstructionError: [3, { Custom: 1 }] }, ixs, ["Program log: Error: insufficient funds", "Program whirL... failed: custom program error: 0x1"]);
    expect(e?.kind).toBe("insufficient-funds");
    expect(e?.message).toMatch(/increase_liquidity_by_token_amounts_v2/);
  });
  it("copes with bigint payloads", () => {
    expect(decodeSimulationError({ InstructionError: [0, { Custom: 5n }] }, ixs, [])?.message).toMatch(/custom program error 5/);
  });
});
