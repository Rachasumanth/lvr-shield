// Server-side configuration. Keys never reach the browser: nothing here is NEXT_PUBLIC_.
export const config = {
  get coingeckoKey() {
    return process.env.COINGECKO_API_KEY ?? "";
  },
  get coingeckoBase() {
    return process.env.COINGECKO_BASE_URL ?? "https://pro-api.coingecko.com/api/v3";
  },
  get rpcUrl() {
    return process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";
  },
};

export const WHIRLPOOL_PROGRAM_ID = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";

// Cache TTLs (ms). Live boards 30-60s, historical OHLCV longer (locked decision 4).
export const TTL = {
  live: 45_000,
  onchain: 15_000,
  // One shared snapshot per pool (pool stats, on-chain state + tick arrays, 5m candles): the board and the pool page read it, so they cannot disagree
  // inside this window. Board refresh is every 60s from the browser.
  core: 60_000,
  ohlcv5m: 5 * 60_000,
  ohlcv1m: 2 * 60_000,
  ohlcv1h: 60 * 60_000, // 90d of 1h candles for the downtime replay (3 calls per pool): refreshed hourly
  divergence: 5 * 60_000,
  compare: 5 * 60_000,
  reference: 5 * 60_000,
  static: 60 * 60_000,
};
