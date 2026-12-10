import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scrubSecrets } from "../src/lib/simulate";

const URL_ = "https://mainnet.fake-rpc.example/v1/abc123SECRET";
describe("scrubSecrets", () => {
  const old = { ...process.env };
  beforeEach(() => {
    process.env.SOLANA_RPC_URL = URL_;
    process.env.COINGECKO_API_KEY = "CG-testkey1234567890";
  });
  afterEach(() => Object.assign(process.env, old));
  it("removes the configured RPC URL, api-key query params and CoinGecko keys", () => {
    const m = scrubSecrets(`fetch failed for ${URL_} and https://x.helius-rpc.com/?api-key=ZZZ999 with CG-testkey1234567890`);
    expect(m).not.toContain("abc123SECRET");
    expect(m).not.toContain("ZZZ999");
    expect(m).not.toContain("testkey1234567890");
  });
  it("leaves ordinary messages alone", () => expect(scrubSecrets("insufficient funds")).toBe("insufficient funds"));
});
