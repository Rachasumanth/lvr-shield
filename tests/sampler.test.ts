import { mkdtempSync, rmSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Fx = { accounts: { address: string; kind: string; owner: string | null; dataBase64: string | null }[] };
const fx = JSON.parse(readFileSync(new URL("./fixtures/whirlpool-accounts.json", import.meta.url), "utf8")) as Fx;
let dir: string;

beforeEach(() => {
  vi.resetModules();
  (globalThis as unknown as { __lvrState?: unknown }).__lvrState = undefined;
  dir = mkdtempSync(join(tmpdir(), "lvr-sampler-"));
  process.env.LVR_STATE_DIR = dir;
});
afterEach(() => {
  delete process.env.LVR_STATE_DIR;
  vi.doUnmock("../src/lib/orca");
  rmSync(dir, { recursive: true, force: true });
});

describe("sampler", () => {
  it("one getMultipleAccounts call for all curated pools, decodes real account bytes, stores one sample per pool, records status", async () => {
    const getMultipleAccounts = vi.fn(async (addrs: string[]) => ({
      slot: 480_000_000,
      accounts: addrs.map((a) => {
        const f = fx.accounts.find((x) => x.kind === "whirlpool" && x.address === a);
        return f?.dataBase64 ? { data: new Uint8Array(Buffer.from(f.dataBase64, "base64")), owner: f.owner! } : null; // pools not in the fixture are "missing"
      }),
    }));
    vi.doMock("../src/lib/orca", async (orig) => ({ ...(await orig<typeof import("../src/lib/orca")>()), getMultipleAccounts }));
    const { sampleOnce, samplerStatus, sampleCounts } = await import("../src/lib/sampler");
    const { POOLS } = await import("../src/lib/pools");
    const r = await sampleOnce();
    expect(getMultipleAccounts).toHaveBeenCalledTimes(1);
    expect(getMultipleAccounts.mock.calls[0][0]).toEqual(POOLS.map((p) => p.address));
    expect(r.ok).toBe(true);
    expect(r.stored).toBe(4); // the four pools captured in the fixture
    expect(samplerStatus().lastSuccessAt).not.toBeNull();
    expect(samplerStatus().consecutiveFailures).toBe(0);
    const counts = sampleCounts();
    expect(Object.values(counts).filter((n) => n === 1)).toHaveLength(4);
    // the sample on disk carries the u128 fee growth as a decimal string
    const { getSamples } = await import("../src/lib/stateStore");
    const nvda = POOLS.find((p) => p.name === "NVDAx / USDC")!;
    const s = getSamples(nvda.address)[0];
    expect(BigInt(s.fa)).toBeGreaterThan(0n);
    expect(s.slot).toBe(480_000_000);
    // a second pass in the same instant adds nothing (same slot / under the minimum gap)
    expect((await sampleOnce()).stored).toBe(0);
  });

  it("an RPC failure is recorded, never thrown, and clears on the next success", async () => {
    let fail = true;
    const getMultipleAccounts = vi.fn(async () => {
      if (fail) throw new Error("RPC getMultipleAccounts: HTTP 429 from https://mainnet.helius-rpc.com/?api-key=SECRET");
      return { slot: 1, accounts: [] };
    });
    vi.doMock("../src/lib/orca", async (orig) => ({ ...(await orig<typeof import("../src/lib/orca")>()), getMultipleAccounts }));
    const { sampleOnce, samplerStatus } = await import("../src/lib/sampler");
    const r = await sampleOnce();
    expect(r.ok).toBe(false);
    expect(r.error).not.toMatch(/SECRET|https?:/);
    expect(samplerStatus().consecutiveFailures).toBe(1);
    fail = false;
    expect((await sampleOnce()).ok).toBe(true);
    expect(samplerStatus().consecutiveFailures).toBe(0);
    expect(samplerStatus().lastError).toBeNull();
  });
});
