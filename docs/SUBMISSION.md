# Submission draft: LVR Shield

Long Tail hackathon, Trading & Financial Markets track. Draft answers for each field of the submission form. Paste the text in the quoted blocks.

## Placeholders to fill before submitting

- [ ] `<DEMO_VIDEO_URL>`: link to the demo video (YouTube, Loom or X, up to 3 minutes, viewable by anyone with the link). Used in the form field "Demo video" below and in `README.md` (line "Demo video").
- [ ] `<X_HANDLE>`: X handles of the team members. Used in the form field "Team members' X handles" below.

Not placeholders, but check them too:

- [ ] The GitHub repository is public (it is private until the manager makes it public at handover). Open it in a private browser window to confirm.
- [ ] `docs/screenshots/board.png`, `pool.png`, `regime.png` and `staging.png` exist; the README embeds them.
- [ ] No API key is in the repository: `.env.example` has placeholders only.

## What judges can check in 2 minutes

1. Open the live app: https://lvr-shield.100-49-174-38.sslip.io. The board loads every pool with MEASURED and MODEL ESTIMATE column groups. Read the sign of the net yield column. The first load can take several seconds while caches warm.
2. Open the SOL/USDC pool: https://lvr-shield.100-49-174-38.sslip.io/pool/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE. Open the **Formula & Inputs** drawer and compare the robust sigma with the raw 5-minute and the CoinGecko reference values. Scroll to the fee-tier comparison and the out-of-range card (simulated against replayed).
3. Open a tokenized stock, NVDAx/USDC: https://lvr-shield.100-49-174-38.sslip.io/pool/6R4r93V5fcMzc13CL2enEepDSYcr4Qx3ptZBDwudTXCo. Read the regime table (US market hours against off-hours and weekend).
4. On any pool, use "Simulate as funded public wallet (demo)" in the staging panel: it shows the decoded instructions and the Orca program logs without connecting a wallet.
5. Check the service: https://lvr-shield.100-49-174-38.sslip.io/api/health.
6. Read the derivations: [docs/METHODOLOGY.md](METHODOLOGY.md). Reproduce locally with the README: `npm ci && npm test`.

## Form fields

### Public GitHub repository

> https://github.com/Rachasumanth/lvr-shield

The repository is private until the manager makes it public at handover. The README has setup steps, `.env.example`, the CoinGecko and Solana sections, screenshots, and what was built during the hackathon.

### Demo video (up to 3 minutes)

> `<DEMO_VIDEO_URL>`

### Project name and one-line pitch

> **LVR Shield**: a risk board for Orca Whirlpool liquidity providers that nets each pool's fee APR against the loss-versus-rebalancing arbitrageurs take, using CoinGecko data and Solana, and separates what is measured from what is modeled.

### What role does Coingecko API play in your project?

> CoinGecko supplies every market input; without it the app cannot produce a number. Pool OHLCV (`/onchain/networks/solana/pools/{address}/ohlcv/minute`, 5-minute candles for 7 days, and `/hour` for 90 days, with `currency=token`) is the price and volume history behind sigma, the regime volume split and the out-of-range replay, which uses candle highs and lows. The pool endpoints (`/pools/multi`, `/pools/{address}`) give TVL and 24h volume, which set fee income, breakeven volume and volume coverage. `/tokens/{mint}/pools` finds same-pair pools so the app can compare fee tiers. The reference price comes from `/rwas/{id}/tickers` and `/rwas/{id}/market_chart` for tokenized stocks, and from `/coins/{id}/market_chart` and `/simple/price` for SPL tokens. It is used twice: as a volatility cross-check (the app warns when its robust sigma differs from the reference-series sigma by more than 25%) and as the price each pool is measured against (divergence in basis points, split by US market hours for stocks). `/tokens/{mint}/top_holders` finds wallets for the demo simulation. The key is server-side on an Analyst plan, with caching and throttling. "Powered by CoinGecko" appears in the header and footer.

### How does your project use Solana?

> The app reads each Orca Whirlpool account on-chain (price, tick, active liquidity, fee rate, protocol fee) and the tick arrays behind the effective liquidity used for fee income. CoinGecko lists no fee tier for Orca pools, so the chain is the source for it. Open-position and close-position transactions are built server-side with `@orca-so/whirlpools` and `@solana/kit`, unsigned, then decoded into a readable instruction list and simulated with `simulateTransaction` on live mainnet state, either as the user's own wallet or as a funded public wallet (read-only demo). Users connect through Wallet Standard (Phantom, Solflare). Signing and sending happen only in the user's wallet, only after a guard passes (own-wallet simulation succeeded, inputs unchanged, balances cover the amounts and fees) and the user confirms. The server never holds a user key and never sends.

### Team members' X handles

> `<X_HANDLE>`

### Any feedback on building with Coingecko API?

> One key covered pool data, OHLCV and reference prices, which kept the build simple. What helped: `include=base_token,quote_token` returns `coingecko_coin_id`, which made mapping pool tokens to reference prices easy; `/tokens/{mint}/pools` made same-pair, other-fee-tier comparison possible; `currency=token` OHLCV gives volume in quote units, which fits the LVR formula directly. What we would ask for: (1) the fee tier in Solana CLMM pool responses. `pool_fee_percentage` was null for the Orca pools we used, so we read the fee rate from the Whirlpool account. (2) Finer history for RWA charts. `market_chart` gives 5-minute points for 1 day but hourly points at 7 days, so our longer volatility cross-check is coarser than the pool data. Note for other builders: OHLCV omits intervals without trades, so compute returns over the real elapsed time.

## Known limits

Every figure of LVR, net yield and out-of-range time is a model estimate under stated assumptions: zero-drift price, constant sigma, a liquidity distribution over the last 24 hours reconstructed from today's tick arrays, one day of volume, and some residual microstructure noise in sigma. LVR is not total inventory risk. The simulated and the replayed out-of-range time can differ. Thin sibling pools are flagged unreliable. The tokenized-stock reference price is a CoinGecko aggregate across issuers and venues, not an NYSE or NASDAQ feed, and exchange holidays are not modeled. Close-position staging was not tested against a live position. The app was not exercised with a real mainnet send because the author had no funds; the guard logic is unit-tested and the Wallet Standard path was tested against a mock wallet and by simulation. The funded-wallet simulation is a read-only demo, not the user's wallet. Not financial advice.
