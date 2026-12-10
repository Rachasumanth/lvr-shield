# LVR Shield

Orca Whirlpools LP risk board. Separates **MEASURED** data from **MODEL ESTIMATE** output. Read-only: it stages unsigned transactions for review and never signs or sends anything (no mainnet spend).

## What is measured vs modeled
| Group | Fields |
|---|---|
| **MEASURED** | Pool TVL, 24h volume, fee tier (onchain `feeRate`), pool prices (onchain `sqrtPrice`, CoinGecko pool OHLCV), realized cross-venue divergence, CoinGecko reference prices |
| **MODEL ESTIMATE** | Estimated LVR drag, projected net yield (Fee APR − Modeled LVR), simulated out-of-range downtime, stress-planner outputs |

Locked formula (Milionis et al., continuous-time CLMM): `LVR rate = σ² · L · √P / 4` (quote units per unit time) while in range; 0 LVR and 0 fees out of range. Every pool page has a **Formula & Inputs** drawer showing P, active L, tick bounds, lookback window, annualized σ, assumptions and the raw CoinGecko JSON fields used.

σ is realized from **5-minute** pool OHLCV (`currency=token`, 7 days), annualized with real elapsed time between candles; missing intervals are never filled.

## Reference price terminology
"CoinGecko Global Multi-Venue / Multi-Issuer Reference Price": `/rwas/{id}/tickers` (volume-weighted over non-stale venues), `/rwas/{id}/market_chart`, `/coins/{id}/market_chart`, `/simple/price`. It is an aggregate over issuers and CEX/DEX venues, not a direct exchange equity quote. US market hours / off-hours / weekend regimes come from timestamps only (America/New_York, DST aware; exchange holidays are not modeled).

## Scope
- DEX: Orca Whirlpools only (active tick, tick spacing and active liquidity L read from the Whirlpool account via Solana RPC). Meteora DLMM is not included; Raydium CLMM is dropped.
- Data split: Solana RPC gives live L / tick; CoinGecko gives OHLCV for σ, reference prices, pool discovery, volume, TVL.
- Pools: 15 curated pools in `data/pools.json` (8 SPL pairs, 7 tokenized stocks). Candidates that fail clean-coverage checks are excluded, never approximated. See `data/verification-report.json`.

## Commands
```
npm run verify:pools     # Day-1 verification: OHLCV cleanliness + reference coverage, writes data/*.json
npm run test:range-flip  # range-flip claim test (numeric LVR vs formula, flip to single asset, live onchain checks)
npm test                 # unit tests
npm run build && npm start
```

## Environment (server-side only; never NEXT_PUBLIC)
`COINGECKO_API_KEY`, `COINGECKO_BASE_URL` (default `https://pro-api.coingecko.com/api/v3`), `SOLANA_RPC_URL`. See `.env.example`.

## API
- `GET /api/pools` board (45s cache), `GET /api/pools/:address?lo=&hi=&horizon=` full snapshot, `POST /api/plan` stress scenarios, `POST /api/stage` unsigned open/close position transaction, `GET /api/health`.
- Only curated pool addresses are served. Responses are cached (live 30–60s, OHLCV 2–5 min) with request throttling, so traffic stays far below 500 RPM.

## Deploy (Vercel)
```
vercel link
vercel env add COINGECKO_API_KEY production
vercel env add SOLANA_RPC_URL production
vercel env add COINGECKO_BASE_URL production
vercel --prod
```

## Model limits
Zero-drift GBM, constant σ and active L, today's 24h volume assumed to flow through today's active L, 5m σ includes some microstructure noise (1h σ on SOL/USDC was ~20% lower than 5m in testing). Concentrated ranges amplify both fee APR and LVR drag.
