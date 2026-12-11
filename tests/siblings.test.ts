import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { WhirlpoolDeployment, WHIRLPOOL_DISCRIMINATOR } from "@orca-so/whirlpools-client";
import { decodeWhirlpool } from "../src/lib/orca";
import { POOLS } from "../src/lib/pools";
import {
  ADAPTIVE_FEE_TIER_INDICES,
  candidateAddresses,
  classifyCandidates,
  configOf,
  FEE_TIER_INDICES,
  orcaMintOrder,
  orientCandles,
  parseSiblingMarkets,
  rankSiblings,
  STATIC_FEE_TIER_INDICES,
  whirlpoolPda,
  WHIRLPOOLS_CONFIG,
} from "../src/lib/siblings";

type Fx = { accounts: { address: string; kind: string; pool: string; owner: string; dataBase64?: string }[] };
const fx = JSON.parse(readFileSync(new URL("./fixtures/whirlpool-accounts.json", import.meta.url), "utf8")) as Fx;
const PROGRAM = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const bytesOf = (address: string) => new Uint8Array(Buffer.from(fx.accounts.find((a) => a.address === address)!.dataBase64!, "base64"));
const SOLUSDC = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";
const NVDAX = "6R4r93V5fcMzc13CL2enEepDSYcr4Qx3ptZBDwudTXCo";
const TSLAX = "9p7abUFv31ycgu9kckvnoqMMvBy67dqTDM2m6HP9xokN";
const SPCXX = "ASAxmEaTT1HFe3mVC3zbKDE4tuB28W7732XQrEMBM5W2";
const u16 = (d: Uint8Array, off: number, v: number) => {
  new DataView(d.buffer, d.byteOffset, d.byteLength).setUint16(off, v, true);
  return d;
};
const clone = (d: Uint8Array) => new Uint8Array(d);

describe("Whirlpool PDA derivation (real account bytes)", () => {
  it("uses Orca's mainnet config; the account stores it at bytes 8..40", () => {
    expect(WHIRLPOOLS_CONFIG).toBe(WhirlpoolDeployment.mainnet.configAddress);
    for (const a of [SOLUSDC, NVDAX, TSLAX, SPCXX]) expect(configOf(bytesOf(a))).toBe(WHIRLPOOLS_CONFIG);
  });

  it("re-derives each curated pool's own address from its mints, config and fee tier index (static 4 and adaptive 1027 / 1029)", async () => {
    const cases = [
      { address: SOLUSDC, seed: 4, adaptive: false },
      { address: NVDAX, seed: 1027, adaptive: true },
      { address: TSLAX, seed: 1027, adaptive: true },
      { address: SPCXX, seed: 1029, adaptive: true },
    ];
    for (const c of cases) {
      const d = bytesOf(c.address);
      const wp = decodeWhirlpool(c.address, d, 0, 0);
      expect(wp.feeTierIndexSeed).toBe(c.seed);
      expect(wp.adaptive).toBe(c.adaptive);
      // mint order stored in the account is Orca's (mintA < mintB, byte-wise)
      expect(orcaMintOrder(wp.tokenMintA, wp.tokenMintB)).toEqual([wp.tokenMintA, wp.tokenMintB]);
      expect(await whirlpoolPda(wp.tokenMintA, wp.tokenMintB, wp.feeTierIndexSeed, configOf(d))).toBe(c.address);
      // the wrong fee tier index, wrong mint order or wrong config does NOT give the address
      expect(await whirlpoolPda(wp.tokenMintA, wp.tokenMintB, wp.feeTierIndexSeed + 1)).not.toBe(c.address);
      expect(await whirlpoolPda(wp.tokenMintB, wp.tokenMintA, wp.feeTierIndexSeed)).not.toBe(c.address);
    }
  });

  it("derives the curated pools that have no fixture from pools.json mints (Orca's byte order) and the fee-tier index = tick spacing", async () => {
    // WETH / SOL, JUP / SOL, WBTC / SOL, Bonk / SOL are static tick-spacing-8 pools; $WIF / SOL and JLP / SOL are tick-spacing-4 pools (verified against the chain)
    const byName = (n: string) => POOLS.find((p) => p.name === n)!;
    for (const [name, index] of [["WETH / SOL", 8], ["JUP / SOL", 8], ["WBTC / SOL", 8], ["Bonk / SOL", 8], ["$WIF / SOL", 4], ["JLP / SOL", 4]] as const) {
      const p = byName(name);
      expect(p.tickSpacing).toBe(index);
      const [a, b] = orcaMintOrder(p.base.mint, p.quote.mint);
      expect(await whirlpoolPda(a, b, index)).toBe(p.address);
    }
  });

  it("covers every curated pool: its address is among its pair's candidate PDAs", async () => {
    for (const p of POOLS) {
      const [a, b] = orcaMintOrder(p.base.mint, p.quote.mint);
      const cands = await candidateAddresses(a, b);
      expect(cands.map((c) => c.address)).toContain(p.address);
    }
  });

  it("lists static tiers (index = tick spacing) and the adaptive tiers 1025..1036 without duplicates", () => {
    expect(new Set(FEE_TIER_INDICES).size).toBe(FEE_TIER_INDICES.length);
    expect([...STATIC_FEE_TIER_INDICES]).toEqual([1, 2, 4, 8, 16, 64, 96, 128, 256, 32896]);
    expect([...ADAPTIVE_FEE_TIER_INDICES]).toEqual([1025, 1026, 1027, 1028, 1029, 1030, 1031, 1032, 1033, 1034, 1035, 1036]);
    expect(FEE_TIER_INDICES).toContain(1027);
  });
});

describe("candidate filtering (fixtures built from real account bytes)", () => {
  const base = bytesOf(SOLUSDC);
  const wp = decodeWhirlpool(SOLUSDC, base, 9, 6);
  const mk = (index: number) => ({ feeTierIndex: index, address: `Cand${index}${"1".repeat(30)}` });
  const sibling = (ts: number, seed: number, fee: number) => u16(u16(u16(clone(base), 41, ts), 43, seed), 45, fee);
  const run = (accounts: ({ data: Uint8Array; owner: string } | null)[], cands: { feeTierIndex: number; address: string }[]) => classifyCandidates({ candidates: cands, accounts, mintA: wp.tokenMintA, mintB: wp.tokenMintB, decA: 9, decB: 6, slot: 7 });

  it("keeps initialized same-pair accounts and counts unused tiers without listing them", () => {
    const cands = [mk(2), mk(8), mk(1027), mk(16)];
    const r = run([{ data: sibling(2, 2, 200), owner: PROGRAM }, { data: sibling(8, 8, 500), owner: PROGRAM }, { data: sibling(2, 1027, 200), owner: PROGRAM }, null], cands);
    expect(r.siblings.map((s) => s.feeTierIndex)).toEqual([2, 8, 1027]);
    expect(r.siblings.map((s) => [s.wp.tickSpacing, s.wp.feeRate, s.wp.adaptive])).toEqual([[2, 200, false], [8, 500, false], [2, 200, true]]);
    expect(r.notInitialized).toBe(1);
    expect(r.skipped).toEqual([]);
  });

  it("rejects, with a reason, a wrong owner, a non-Whirlpool account, a foreign config, other mints and a mismatched fee-tier seed", () => {
    const wrongConfig = sibling(2, 2, 200);
    wrongConfig[8] ^= 0xff;
    const wrongMint = sibling(8, 8, 500);
    wrongMint[181] ^= 0xff; // token mint B
    const noDisc = sibling(16, 16, 1600);
    noDisc[0] ^= 0xff;
    const r = run(
      [
        { data: sibling(1, 1, 100), owner: "11111111111111111111111111111111" },
        { data: wrongConfig, owner: PROGRAM },
        { data: wrongMint, owner: PROGRAM },
        { data: noDisc, owner: PROGRAM },
        { data: sibling(64, 4, 3000), owner: PROGRAM }, // derived from index 64 but the account says seed 4
        { data: new Uint8Array(100), owner: PROGRAM },
      ],
      [mk(1), mk(2), mk(8), mk(16), mk(64), mk(128)],
    );
    expect(r.siblings).toEqual([]);
    const reason = (i: number) => r.skipped.find((s) => s.feeTierIndex === i)!.reason;
    expect(reason(1)).toMatch(/not the Orca Whirlpool program/);
    expect(reason(2)).toMatch(/whirlpoolsConfig/);
    expect(reason(8)).toMatch(/token mints differ/);
    expect(reason(16)).toMatch(/not a Whirlpool account/);
    expect(reason(64)).toMatch(/fee_tier_index_seed 4 differs from the PDA seed 64/);
    expect(reason(128)).toMatch(/not a Whirlpool account/);
    expect(r.skipped).toHaveLength(6);
  });

  it("the discriminator constant is the first 8 bytes of a real account", () => {
    expect([...base.subarray(0, 8)]).toEqual([...WHIRLPOOL_DISCRIMINATOR]);
  });
});

describe("discoverSiblings (RPC mocked with real bytes)", () => {
  const load = async (selfBytes: Uint8Array, extra: Map<number, Uint8Array>) => {
    vi.resetModules();
    const seen: string[][] = [];
    vi.doMock("../src/lib/orca", async (orig) => {
      const real = await orig<typeof import("../src/lib/orca")>();
      return {
        ...real,
        getMultipleAccounts: async (addrs: string[]) => {
          seen.push(addrs);
          const s = await import("../src/lib/siblings");
          const w = real.decodeWhirlpool("x", selfBytes, 0, 0);
          const cands = await s.candidateAddresses(w.tokenMintA, w.tokenMintB);
          const idxOf = new Map(cands.map((c) => [c.address, c.feeTierIndex]));
          return { slot: 123, accounts: addrs.map((a, i) => (i === 0 ? { data: selfBytes, owner: PROGRAM } : extra.has(idxOf.get(a)!) ? { data: extra.get(idxOf.get(a)!)!, owner: PROGRAM } : null)) };
        },
      };
    });
    const mod = await import("../src/lib/siblings");
    return { mod, seen };
  };
  const self = { address: SOLUSDC, mintA: "", mintB: "", decA: 9, decB: 6 };
  const prep = () => {
    const w = decodeWhirlpool(SOLUSDC, bytesOf(SOLUSDC), 9, 6);
    return { ...self, mintA: w.tokenMintA, mintB: w.tokenMintB };
  };
  const sib = (ts: number, seed: number, fee: number) => u16(u16(u16(clone(bytesOf(SOLUSDC)), 41, ts), 43, seed), 45, fee);

  it("reads the pool and all candidate PDAs in ONE getMultipleAccounts call and verifies config + own PDA", async () => {
    const { mod, seen } = await load(bytesOf(SOLUSDC), new Map([[2, sib(2, 2, 200)], [8, sib(8, 8, 500)]]));
    const d = await mod.discoverSiblings(prep());
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(mod.FEE_TIER_INDICES.length); // self + (candidates - self)
    expect(seen[0][0]).toBe(SOLUSDC);
    expect(d.configVerified && d.pdaVerified).toBe(true);
    expect(d.found).toBe(2);
    expect(d.siblings.map((s) => s.feeTierIndex).sort((a, b) => a - b)).toEqual([2, 8]);
    expect(d.notInitialized).toBe(mod.FEE_TIER_INDICES.length - 1 - 2);
    expect(d.slot).toBe(123);
    vi.doUnmock("../src/lib/orca");
  });

  it("refuses to list pools when the curated pool's account is under another config or does not match its PDA", async () => {
    const other = clone(bytesOf(SOLUSDC));
    other[8] ^= 0xff;
    const a = await load(other, new Map());
    await expect(a.mod.discoverSiblings(prep())).rejects.toThrow(/PDA check failed/);
    const seed = u16(clone(bytesOf(SOLUSDC)), 43, 8); // account claims seed 8, but its address is the seed-4 PDA
    const b = await load(seed, new Map());
    await expect(b.mod.discoverSiblings(prep())).rejects.toThrow(/re-derived address differs/);
    vi.doUnmock("../src/lib/orca");
  });
});

describe("ranking and CoinGecko pricing", () => {
  const it0 = (address: string, indexed: boolean, vol: number, tvl: number, L: bigint) => ({ address, indexed, volume24hUsd: vol, tvlUsd: tvl, liquidityRaw: L });
  it("ranks CoinGecko-indexed pools by 24h volume first, then on-chain-only pools by L; drops on-chain-only pools with no liquidity; caps with a reason", () => {
    const items = [it0("onchainSmall", false, 0, 0, 5n), it0("v1", true, 100, 9, 1n), it0("empty", false, 0, 0, 0n), it0("v3", true, 5000, 1, 1n), it0("onchainBig", false, 0, 0, 50n), it0("v2", true, 100, 20, 1n), it0("v0", true, 0, 5, 0n)];
    const { kept, dropped } = rankSiblings(items, 5);
    expect(kept.map((k) => k.address)).toEqual(["v3", "v2", "v1", "v0", "onchainBig"]);
    expect(dropped.map((d) => d.item.address)).toEqual(["empty", "onchainSmall"]);
    expect(dropped[0].reason).toMatch(/^not indexed by CoinGecko and zero active liquidity/);
    expect(dropped[1].reason).toMatch(/^beyond the 5-row cap/);
  });

  it("treats a pool as indexed only when CoinGecko returns real TVL and 24h volume numbers", () => {
    const row = (address: string, reserve: string | null, h24: string | null) => ({ id: `solana_${address}`, attributes: { address, reserve_in_usd: reserve, base_token_price_usd: "100", quote_token_price_usd: "1", volume_usd: { h24 } }, relationships: { base_token: { data: { id: "solana_B" } }, quote_token: { data: { id: "solana_Q" } } } });
    const m = parseSiblingMarkets({ data: [row("a", "1000", "50"), row("b", null, null), row("c", "10", null), row("d", "0", "0")] });
    expect([...m.keys()]).toEqual(["a", "d"]);
    expect(m.get("a")).toMatchObject({ tvlUsd: 1000, volume24hUsd: 50, baseMint: "B", quoteMint: "Q" });
    expect(parseSiblingMarkets(null).size).toBe(0);
  });
});

describe("candle orientation", () => {
  const c = [{ t: 0, o: 0.02, h: 0.025, l: 0.01, c: 0.0125, v: 4 }]; // SOL per USDC; v in SOL
  it("leaves an orientation-matching pool unchanged", () => {
    expect(orientCandles(c, false)).toBe(c);
  });
  it("inverts prices (high and low swap) and converts volume from the base token to quote units at the candle close", () => {
    const [x] = orientCandles(c, true);
    expect(x.o).toBeCloseTo(50, 9);
    expect(x.h).toBeCloseTo(100, 9); // 1 / low
    expect(x.l).toBeCloseTo(40, 9); // 1 / high
    expect(x.c).toBeCloseTo(80, 9);
    expect(x.v).toBeCloseTo(4 / 0.0125, 9); // 4 SOL at 80 USDC per SOL = 320 USDC
    expect(x.l).toBeLessThanOrEqual(Math.min(x.o, x.c));
    expect(x.h).toBeGreaterThanOrEqual(Math.max(x.o, x.c));
  });
});
