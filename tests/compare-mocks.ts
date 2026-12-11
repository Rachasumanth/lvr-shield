// Shared mocks for the sibling comparison tests: real Whirlpool account bytes (tests/fixtures), one mocked getMultipleAccounts call, a mocked
// CoinGecko pools/multi response, mocked 5m candles and a mocked liquidity profile. Not a test file (vitest only runs *.test.ts).
import { readFileSync } from "node:fs";
import { vi } from "vitest";
import type { Candle } from "../src/lib/coingecko";

const fx = JSON.parse(readFileSync(new URL("./fixtures/whirlpool-accounts.json", import.meta.url), "utf8")) as { accounts: { address: string; dataBase64?: string }[] };
export const SELF = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"; // curated SOL / USDC, fee tier index 4
export const PROGRAM = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
export const SOL = "So11111111111111111111111111111111111111112";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const selfBytes = () => new Uint8Array(Buffer.from(fx.accounts.find((a) => a.address === SELF)!.dataBase64!, "base64"));

const setU16 = (d: Uint8Array, off: number, v: number) => new DataView(d.buffer, d.byteOffset, d.byteLength).setUint16(off, v, true);
const setU64 = (d: Uint8Array, off: number, v: bigint) => new DataView(d.buffer, d.byteOffset, d.byteLength).setBigUint64(off, v, true);

export type SibSpec = {
  index: number; // fee tier index (PDA seed)
  ts: number;
  fee: number; // feeRate in 1e-6
  L?: bigint; // raw active liquidity (low 64 bits)
  config?: "other"; // account under a different whirlpoolsConfig (must be rejected)
  mintB?: "other"; // account of a different pair (must be rejected)
  tvl?: number | null; // CoinGecko reserve_in_usd; null = CoinGecko returns null / does not list it
  vol?: number | null;
  inverted?: boolean; // CoinGecko lists it as USDC / SOL
};

export function synthCandles(n = 2016): Candle[] {
  const t0 = Math.floor(Date.now() / 1000 / 300) * 300 - (n - 1) * 300;
  let x = 0;
  return Array.from({ length: n }, (_, i) => {
    const o = 100 * Math.exp(x);
    x += 0.0007 * Math.sin(i * 1.7) + 0.0004 * Math.cos(i * 0.37);
    const c = 100 * Math.exp(x);
    return { t: t0 + i * 300, o, h: Math.max(o, c) * 1.0002, l: Math.min(o, c) * 0.9998, c, v: 1000 };
  });
}

export async function mockCompare(sibs: SibSpec[], opts: { insufficientSiblingL?: boolean } = {}) {
  vi.resetModules();
  const { candidateAddresses } = await import("../src/lib/siblings");
  const { decodeWhirlpool } = await import("../src/lib/orca");
  const self = selfBytes();
  const w0 = decodeWhirlpool(SELF, self, 9, 6);
  const cands = await candidateAddresses(w0.tokenMintA, w0.tokenMintB);
  const addrOf = (index: number) => cands.find((c) => c.feeTierIndex === index)!.address;
  const bytes = new Map<string, Uint8Array>([[SELF, self]]);
  for (const s of sibs) {
    const d = new Uint8Array(self);
    setU16(d, 41, s.ts);
    setU16(d, 43, s.index);
    setU16(d, 45, s.fee);
    setU64(d, 49, s.L ?? 10n ** 14n);
    setU64(d, 57, 0n);
    if (s.config === "other") d[8] ^= 0xff;
    if (s.mintB === "other") d[181] ^= 0xff;
    bytes.set(addrOf(s.index), d);
  }
  const candles = synthCandles();
  const multi = (path: string) => {
    const want = path.split("/multi/")[1].split(/[?]/)[0].split(",");
    const data = sibs
      .filter((s) => want.includes(addrOf(s.index)) && s.vol !== undefined)
      .map((s) => ({
        id: `solana_${addrOf(s.index)}`,
        attributes: { address: addrOf(s.index), name: s.inverted ? "USDC / SOL" : "SOL / USDC", reserve_in_usd: s.tvl == null ? null : String(s.tvl), base_token_price_usd: s.inverted ? "1" : "100", quote_token_price_usd: s.inverted ? "100" : "1", volume_usd: { h24: s.vol == null ? null : String(s.vol) } },
        relationships: { base_token: { data: { id: `solana_${s.inverted ? USDC : SOL}` } }, quote_token: { data: { id: `solana_${s.inverted ? SOL : USDC}` } }, dex: { data: { id: "orca" } } },
      }));
    return { data };
  };
  vi.resetModules(); // the imports above bound the REAL orca/coingecko modules: drop them so compare.ts and siblings.ts see the mocks below
  const calls = { multi: 0, ohlcv: [] as string[], mga: 0, liq: [] as string[] };
  const selfPool = {
    id: `solana_${SELF}`,
    attributes: { address: SELF, name: "SOL / USDC", base_token_price_usd: "100", quote_token_price_usd: "1", base_token_price_quote_token: "100", reserve_in_usd: "1e7", volume_usd: { h24: "1000000" }, price_change_percentage: { h24: "1" }, pool_created_at: "2024-01-01T00:00:00Z" },
    relationships: { base_token: { data: { id: `solana_${SOL}` } }, quote_token: { data: { id: `solana_${USDC}` } }, dex: { data: { id: "orca" } } },
  };
  vi.doMock("../src/lib/coingecko", () => ({
    cg: async (path: string) => {
      if (!path.includes("/pools/multi/")) throw new Error(`unexpected CoinGecko call ${path}`);
      calls.multi++;
      return multi(path);
    },
    getPoolOhlcv: async (address: string) => {
      calls.ohlcv.push(address);
      return candles;
    },
    getPool: async () => ({ data: selfPool }),
  }));
  vi.doMock("../src/lib/adaptiveFee", async (orig) => ({ ...(await orig<typeof import("../src/lib/adaptiveFee")>()), fetchOrcaStats: async () => null }));
  vi.doMock("../src/lib/orca", async (orig) => {
    const real = await orig<typeof import("../src/lib/orca")>();
    return {
      ...real,
      fetchWhirlpool: async (address: string) => real.decodeWhirlpool(address, bytes.get(address) ?? self, 9, 6, 1),
      getMultipleAccounts: async (addrs: string[]) => {
        calls.mga++;
        return { slot: 99, accounts: addrs.map((a) => (bytes.has(a) ? { data: bytes.get(a)!, owner: PROGRAM } : null)) };
      },
    };
  });
  // The tick-array profile needs RPC tick arrays: stub it with an L_eff 20% above the one-tick L (or "insufficient" for siblings).
  vi.doMock("../src/lib/liquidity", async (orig) => {
    const real = await orig<typeof import("../src/lib/liquidity")>();
    const orcaMock = await import("../src/lib/orca");
    const mkLiq = async (q: { address: string }) => {
      calls.liq.push(q.address);
      const wp = real_wp(orcaMock, q.address);
      const Lnow = orcaMock.liquidityReal(wp.liquidityRaw, 9, 6);
      const ok = q.address === SELF || !opts.insufficientSiblingL;
      return { address: q.address, asOf: "2026-01-01T00:00:00.000Z", slot: 7, wp, oracle: null, status: ok ? ("ok" as const) : ("insufficient" as const), reason: ok ? null : "insufficient liquidity data: tick arrays missing", Lnow, Leff: ok ? Lnow * 1.2 : NaN, ratio: ok ? 1.2 : NaN, flagged: false, misstatementPct: ok ? 20 : null, threshold: 0.25, window: { fromSec: 0, toSec: 1, candles: 288, candlesUsed: 288, volumeQuote: 1, volumeUsedShare: 1 }, profile: { arraysRequested: 1, arraysExisting: 1, initializedTicks: 1, coverage: { lo: 0, hi: 1 }, truncated: false, spanTicks: null, spanMinL: null, spanMaxL: null, up: null, down: null }, candlesL: [] };
    };
    const real_wp = (o: typeof orcaMock, address: string) => o.decodeWhirlpool(address, bytes.get(address) ?? self, 9, 6, 7);
    return { ...real, loadLiquidity: mkLiq, getLiquidity: mkLiq };
  });
  const { buildCompare } = await import("../src/lib/compare");
  const { POOLS } = await import("../src/lib/pools");
  const cfg = POOLS.find((p) => p.address === SELF)!;
  return { run: () => buildCompare(cfg, new Set(POOLS.map((p) => p.address))), addrOf, calls, unmock: () => ["coingecko", "adaptiveFee", "orca", "liquidity"].forEach((m) => vi.doUnmock(`../src/lib/${m}`)) };
}
