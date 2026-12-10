import poolsFile from "../../data/pools.json";

export type TokenCfg = { mint: string; symbol: string; decimals: number; cgCoinId: string | null };
export type PoolCfg = {
  address: string;
  name: string;
  category: "spl" | "tokenized-stock";
  rwaId: string | null;
  base: TokenCfg;
  quote: TokenCfg;
  flipped: boolean; // Orca token A is the CoinGecko quote token
  tickSpacing: number | null;
  feeRate: number | null;
};

export const POOLS = (poolsFile as { pools: PoolCfg[] }).pools;
export const POOLS_GENERATED_AT = (poolsFile as { generatedAt: string }).generatedAt;
export const findPool = (address: string) => POOLS.find((p) => p.address === address);
