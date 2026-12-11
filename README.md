# LVR Shield

**An LP risk board for Orca Whirlpools on Solana: it shows what a pool's fee APR hides, the loss-versus-rebalancing (LVR) that arbitrageurs take from liquidity providers, and nets one against the other.**

* Live app: https://lvr-shield.100-49-174-38.sslip.io
* Repository: https://github.com/Rachasumanth/lvr-shield
* Demo video (up to 3 minutes): `<DEMO_VIDEO_URL>`
* Built for the Long Tail hackathon, Trading & Financial Markets track (CoinGecko API + Solana).

![Pool board ranked by modeled net yield at a chosen position size, with MEASURED and MODEL ESTIMATE column groups](docs/screenshots/board.png)
![Pool page for one Orca Whirlpool: measured data, model output, fee check, volatility estimators and out-of-range time](docs/screenshots/pool.png)
![Tokenized-stock regime table: net yield in US market hours, open/close transitions and off-hours](docs/screenshots/regime.png)
![Transaction staging: decoded instructions, simulation logs and the guarded sign-and-send button](docs/screenshots/staging.png)
![My positions](docs/screenshots/positions.png)

Powered by CoinGecko. Price and market data from the CoinGecko API.

## The problem and the thesis

A pool page shows a fee APR. A concentrated-liquidity position also pays a cost that no page shows: every time the market price moves, arbitrageurs trade against the pool at a stale price and the liquidity provider (LP) sells low and buys high relative to a portfolio that simply rebalanced at market prices. That cost is LVR. It grows with the square of volatility, so it weighs most on volatile long-tail pools. Tokenized stocks add a twist: they trade around the clock on Solana while their reference market is closed for most of the week, and their Orca pools charge an adaptive fee that rises with volatility.

The board nets the two: **net yield = fee APR minus modeled LVR drag**, for every curated pool and for a deposit size you choose (default 5,000 USD). What it shows, honestly:

* **The sign depends on the pool, the day and the deposit.** When it was built, most SPL pairs showed negative net yield, and the result for the tokenized stocks depended on pool size and deposit size. Read the live board for the current split.
* **Position size matters on thin pools.** A deposit adds its own liquidity to the pool and earns the share `ell / (L_eff + ell)` of the fees, so on a small pool a large deposit dilutes its own yield. The board shows the dilution and flags a deposit above 10% of the pool's TVL.
* **Range width and the sign of net yield.** For an *infinitesimal* position the ratio of fee APR to LVR drag does not depend on the range, so width changes the size of net yield and never its sign. For a *finite* position it does depend on the range: a narrower range buys more liquidity per dollar, so the position is a larger share of the pool and dilutes its own fees more. At large sizes on a thin pool, range width can change the sign. The planner prints the ratios for your size. The derivation is in [docs/METHODOLOGY.md](docs/METHODOLOGY.md#4-position-size-and-range-width).
* **The fee is not always the fee tier.** Orca adaptive-fee pools (7 of the 15 curated pools, all tokenized stocks) charge more than the base fee stored in the pool account. The app detects them on-chain and models an effective fee, labeled by source.
* **What changes the sign:** the pool and its effective fee, the trading volume, the volatility (sigma), the deposit size, the range at large sizes, and for tokenized stocks the regime (US market hours versus off-hours and weekend).

## What you can do in the app

| Feature | Where | What it does |
|---|---|---|
| Board ranked by net yield | `/` | All curated pools in one table, sorted by modeled net yield at the selected size (also by volume coverage, TVL, 24h volume). Column groups are labeled **MEASURED** and **MODEL ESTIMATE**. Pools with a bad data-quality flag are ranked last, never hidden. |
| Position size | `/` (`?size=`) | Selector for 1K, 5K, 10K or 50K USD (default 5K). Fee APR, Dilution, Net yield, Breakeven volume and Volume coverage are at that size. A flag marks a deposit above 10% of TVL. |
| Pool page | `/pool/{address}` | A MEASURED card and a MODEL ESTIMATE card side by side, for the default hypothetical position of plus or minus 10% around the current price, with a deposit box and a net-yield-at-size table. |
| Base fee and adaptive marker | board and pool page | The Whirlpool account's fee rate is labeled "Base fee". Adaptive-fee pools carry an adaptive marker and show the current adaptive component read from the Oracle account. The "Fee used" column shows the effective fee and its source. |
| Fee check | pool page | "Fee check: measured on-chain vs modeled": the fee per unit of liquidity the chain actually paid (from `fee_growth_global`) next to base fee x window volume / `L_eff`, with the ratio. |
| Data-quality flags | board and pool page | Named flags with thresholds for stale candles, price gap, volume mismatch, turnover, TVL, return outliers and candle coverage. See [Data-quality guards](#data-quality-guards). |
| Formula & Inputs drawer | pool page | The formula, units, price, current tick interval, liquidity, volatility estimators, effective-fee source, assumptions, the algebra for breakeven volume, and the raw CoinGecko JSON fields behind each number. |
| Breakeven sigma, breakeven volume, volume coverage | board and pool page | The volatility and the daily volume at which fees equal LVR, and the ratio of actual 24h volume to breakeven volume. For an infinitesimal position neither depends on range width; at a finite size they do. |
| Same-pair siblings | pool page | Other Orca Whirlpools for the same pair, found by deriving the Whirlpool addresses for every fee tier and validating them on-chain, run through the same model at the same range. Read-only. |
| Volatility estimators | pool page | The robust sigma next to the 60-minute cross-check, the noisy raw 5-minute value and the CoinGecko reference-series value, with a warning when robust and reference differ by more than 25%. |
| Regime split | tokenized-stock pools | Sigma, volume, fee APR, LVR drag and net yield for US market hours, the open/close transitions, and off-hours plus weekend (weekday off-hours and weekend separately), plus pool-versus-reference divergence by regime. |
| Out-of-range time | pool page | Monte Carlo simulation next to a replay of the pool's recorded history, with window counts. The replay says "insufficient history" instead of showing a number when it has fewer than 10 non-overlapping windows. |
| Stress planner | pool page | Your own range, horizon and deposit under named scenarios: sigma x2 and x3, price moves of 10% and 25%, and a crash with high volatility. Prints fee APR / LVR drag at three range widths for your size. |
| My positions | `/` (connected wallet) | Your Whirlpool positions: range, in or out of range, uncollected fees, model net yield for curated pools, and a what-if at -25%, -10%, +10% and +25% price moves. "Stage close" builds and simulates a close. |
| Wallet connect | header | Wallet Standard connect (Phantom, Solflare, any compliant wallet). |
| Transaction staging | pool page, My positions | Open-position and close-position transactions built server-side and unsigned, decoded into a readable instruction list, simulated against live mainnet state, with the program logs shown. |
| Guarded sign and send | pool page, My positions | The button enables only when the guard passes; the transaction is signed and sent by your wallet. See [How Solana is used](#how-solana-is-used). |

## How CoinGecko API is used

CoinGecko is the data source for everything except on-chain pool state. The app does not work without it: sigma, volume, TVL and the reference prices all come from these calls (`src/lib/coingecko.ts`, `candles5m.ts`, `reference.ts`, `compare.ts`, `walletDemo.ts`).

| Endpoint | What it provides | Metric it drives |
|---|---|---|
| `GET /onchain/networks/solana/pools/multi/{addresses}` | TVL (`reserve_in_usd`), 24h volume (`volume_usd.h24`), quote token USD price, pool price, creation time, for up to 30 pools per call | Board rows, volume converted to quote units for fee APR, breakeven volume and volume coverage, the data-quality checks. A second call prices same-pair siblings (TVL and volume), cached 10 minutes. |
| `GET /onchain/networks/solana/pools/{address}?include=base_token,quote_token` | The same fields for one pool, plus token objects with `coingecko_coin_id` | Pool page; mapping each pool token to a CoinGecko coin id when curating pools |
| `GET /onchain/networks/solana/pools/{address}/ohlcv/minute?aggregate=5&currency=token` | 7 days of 5-minute candles in quote-token units, with volume in quote units | Robust sigma, naive 5m sigma, regime sigma and volume, effective liquidity weights, the fee check's window volume, the data-quality checks, 24h divergence against the reference |
| `GET /onchain/networks/solana/pools/{address}/ohlcv/hour?aggregate=1&currency=token` | 90 days of 1-hour candles with highs and lows | Out-of-range replay (pool page) |
| `GET /rwas/{id}/tickers` | Per-venue prices and volumes for a tokenized stock, with stale and anomaly flags | Reference price of tokenized stocks (volume-weighted over live venues), venue and issuer counts |
| `GET /rwas/{id}/market_chart` | Reference price series (5-minute points at 1 day, hourly at 7 days) | Sigma cross-check, pool-versus-reference divergence, regime divergence |
| `GET /coins/{id}/market_chart` | Reference price series for SPL tokens | Same, for non-stock pools |
| `GET /simple/price` | Live USD prices for the tokens in the curated pools, in one call | Live reference price, quote token USD price |
| `GET /onchain/networks/solana/tokens/{mint}/top_holders` | Largest holders of a token | Candidate wallets for the "simulate as a funded public wallet" demo (hints only; balances are re-checked on-chain) |

`/api/health?deep=1` also calls `GET /ping` (at most once a minute).

**Not from CoinGecko.** One non-CoinGecko service is used: Orca's public stats API (`https://api.orca.so/v2/solana/pools/{address}`, 24h fees and volume). It is called only for adaptive-fee pools. It sets the fee only as the fallback when fewer than 6 hours of on-chain fee-growth samples exist, and it is shown as a cross-check on the pool page. It is cached for 10 minutes and fails soft: if it is down, the base fee is used and fee APR is flagged as a lower bound. Everything else on chain comes from the Solana RPC.

**Plan, key and budget.**

* **A CoinGecko Pro or Analyst key is required.** The app sends the key in the `x-cg-pro-api-key` header to the `pro-api.coingecko.com` host. `/rwas/*` and `top_holders` are paid endpoints, and a free Demo key is rejected by the pro host with 401. The hackathon Analyst key (500 requests per minute, 500,000 credits per month) works.
* The key lives only on the server. Responses are cached in process: live pool data 45 s, 5-minute candles refreshed incrementally (one call per pool per refresh after the first full fetch, full rebuild every 6 hours), 1-hour candles 60 min, reference spot prices 5 min, reference series 30 min (1 day) and 2 hours (7 days), sibling pricing 10 min. Concurrent requests for the same key share one upstream call, and a throttle spaces upstream calls 125 ms apart.
* **Credits.** A cold board build costs about 81 CoinGecko calls (credits) and a warm refresh about 24 (`scripts/measure-credits.ts` measures both with your key). In production the server rebuilds the board in the background every 15 minutes by default (`LVR_PREWARM_MIN`, 5 to 15). At the 15-minute default that is about 70,000 credits per month for the refreshes, and roughly 100,000 per month including visitor-triggered pool pages and sibling pricing, about 20% of the 500,000 Analyst allowance. A 5-minute interval costs about three times as much.

**Attribution.** "Powered by CoinGecko" links to CoinGecko in the header and in the footer of every page. The footer also states that reference prices are a CoinGecko aggregate, not an exchange quote.

## How Solana is used

* **On-chain pool state.** The board and pool pages read each Whirlpool account with `getMultipleAccounts`, in one call that also returns the pool's adaptive-fee Oracle account and the tick arrays around the last 7 days of traded prices (at most 40), all at the same slot. From the pool account the app decodes the price (`sqrtPrice`), current tick, tick spacing, `fee_tier_index_seed`, active liquidity `L`, base fee rate, protocol fee rate and `fee_growth_global_a/b`. The owner is checked against the Whirlpool program. The fee is read here because CoinGecko lists no fee tier for Orca pools. The tick arrays rebuild the liquidity profile behind the fee side (see Methodology). Transaction sizing reads the pool account with `getAccountInfo`.
* **Adaptive-fee detection and the Oracle account.** A pool is adaptive when `fee_tier_index_seed` (account byte 43) differs from the tick spacing. For these pools the account's `feeRate` is only the base fee. The app decodes the pool's Oracle PDA (seeds `["oracle", whirlpool]`) and applies Orca's published formula to show the current adaptive fee component.
* **Fee growth.** `fee_growth_global_a/b` are cumulative LP fees per unit of liquidity. A sampler reads all curated pools every 60 seconds in one `getMultipleAccounts` call and persists the readings. The change over a window is the exact fee the chain paid per unit of liquidity. It drives the fee check and, from 6 hours of samples, the effective fee of adaptive pools.
* **Sibling pools.** Whirlpool addresses are PDAs of (config, mint A, mint B, fee-tier index). The app derives the address for each of 22 fee-tier indices (10 static, 12 adaptive), reads them in one call and validates each account on-chain (owner, discriminator, config, mints, fee-tier seed). CoinGecko prices the ones it indexes. See `src/lib/siblings.ts` and `scripts/scan-fee-tiers.ts`.
* **Positions.** `GET /api/positions` uses the Orca SDK (`fetchPositionsForOwner`) through the server RPC, read-only.
* **RPC.** `SOLANA_RPC_URL` is a server-side setting. The URL and any key in it are never sent to the browser, and error messages are scrubbed of them.
* **Transaction building.** Open-position and close-position transactions are built server-side with `@orca-so/whirlpools` and `@solana/kit`. The owner is a no-op signer, so the user's signature slot stays empty. The only key used on the server is the single-use position-NFT mint keypair generated for each open-position request; it is not a user key. **Slippage is not a user input.** Every transaction is built with a fixed tolerance of 100 bps; the UI has no slippage field and sends none.
* **Simulation.** The server calls `simulateTransaction` (signature verification off, recent blockhash replaced, confirmed commitment). It is read-only. Two modes: as your own connected wallet, or as a funded public wallet (a demo mode, below).
* **Decoding.** The transaction is decoded into programs, instruction names (Anchor discriminators for the Whirlpool program), labeled accounts and, on failure, the decoded error. The program logs are shown as returned.
* **Wallet Standard.** The browser connects through Wallet Standard (`@wallet-standard/app`, so Phantom, Solflare and others register themselves) and uses `solana:signAndSendTransaction`.
* **Signing and sending happen only in your wallet.** The server never holds a key, never signs for you and never sends a transaction. The signed transaction never passes through the server.

**Guard.** "Sign & send" is enabled only when all of these hold (`src/lib/walletGuard.ts`):

1. A wallet is connected and supports sign-and-send.
2. The latest simulation was run as that connected wallet, not as a preview address and not as the demo wallet.
3. The request has not changed since that simulation: the action, pool, range, deposit token and amount, or the position mint, and the owner.
4. The simulation succeeded.
5. The wallet's balances are loaded and cover the token maximums and the SOL for fees and rent, with the exact shortfall shown otherwise.

Clicking the button opens a confirmation dialog. Only after you confirm does the app rebuild the transaction, simulate it again with a fresh blockhash and open your wallet, which shows the transaction, signs and submits it. Nothing is sent automatically.

**Funded public wallet demo.** A visitor without funds can still see the Orca program logic succeed. The server finds a real mainnet wallet that holds enough SOL and both pool tokens (candidates from CoinGecko top holders and recent pool activity, all re-verified on-chain) and simulates the same transaction as that wallet. It is read-only. The demo transaction is not returned in signable form and never unlocks the send button.

**My positions and close.** A connected wallet's positions are listed on the board page. Each shows its range, whether it is in range, token amounts, uncollected fees, and for curated pools the model net yield for its range. **Uncollected fees** are the position's recorded `fee_owed` plus the fees accrued since its last update (Orca SDK `collectFeesQuote`); liquidity-mining rewards and Token-2022 transfer fees are not included. The **what-if** table shows the position's value at -25%, -10%, +10% and +25% price moves from the on-chain liquidity formula. The entry cost basis is not on-chain, so **the app does not show gain or loss since entry.** "Stage close" runs the same build, simulate and guard flow as the planner. You can still stage a close by pasting a position mint on the pool page. Positions held in a position bundle are listed but cannot be staged.

**What has been verified.** The close-position transaction was built and simulated server-side (signature verification off) with a real public mainnet wallet that holds Whirlpool positions as the fee payer, and the simulation returned `err: null` (`scripts/positions-check.ts`). It has never been sent: the author has no funds, so no transaction from this app has been sent on mainnet.

## Methodology summary

Full derivations are in [docs/METHODOLOGY.md](docs/METHODOLOGY.md). `P` is quote per base, `sigma` is annualized, `L` is liquidity in real units, `f` is the LP fee (effective fee times one minus the protocol share), `Vq` is the yearly quote-token volume (24h volume times 365), `v` is the value of one unit of position liquidity in the chosen range, and `ell` is the position's own liquidity (`ell = deposit in quote units / v`).

```
LVR rate                = sigma^2 * L * sqrt(P) / 4                (Milionis, Moallemi, Roughgarden, Zhang 2022)
position value          V(P) = ell * v,   v = 2*sqrt(P) - P/sqrt(Pb) - sqrt(Pa)
fee per unit ell        F = f * Vq / (L_eff + ell)                 (ell -> 0 for an infinitesimal position)
LVR per unit ell        R = sigma^2 * sqrt(P) / 4
fee APR = F / v         LVR drag = R / v         net yield = (F - R) / v
breakeven sigma         sigma* = sqrt(4 * F / sqrt(P))
breakeven volume        V* = sigma^2 * (L_eff + ell) * sqrt(P) / (4 * f)
volume coverage         Vq / V*  =  fee APR / LVR drag
full-range check        LVR / V = sigma^2 / 8
```

* **Fee side uses effective liquidity `L_eff`** reconstructed from the Whirlpool tick arrays: a volume-weighted harmonic mean of the liquidity profile over each 5-minute candle's price span, last 24 hours. The single-tick `L_now` is shown alongside, and a flag appears when they differ by more than 25%. The LVR side stays `sigma^2 * sqrt(P) / 4` per unit of liquidity.
* **Position size.** The fee share is `ell / (L_eff + ell)`. LVR per unit of liquidity does not depend on size. For `ell -> 0` the ratio fee APR / LVR drag does not contain the range, so width scales net yield but cannot change its sign. For a finite deposit `ell = Dq / v` grows as the range narrows, which dilutes the fee, so width can change the sign. If the infinitesimal coverage is at most 1, the pool is net negative at every size and width.
* **Effective fee.** Static pools use the base fee. Adaptive pools use `f_eff = base fee x m`, where `m` is, in order: the measured-to-modeled fee-growth ratio over a window of at least 6 hours (clamped to [1, 6], flagged when clamped), else Orca's public 24h fees divided by volume, else 1 with fee APR marked as a lower bound.
* **Noise-robust sigma.** Squared 5-minute returns overstate variance because pool prices carry microstructure noise. The sigma used everywhere is a 30-minute subsampled realized variance averaged over 6 offsets of the 5-minute candles. A 60-minute version is shown as a cross-check and the naive 5-minute value is shown as noisy. A sigma computed from the CoinGecko reference series over the same window is shown too; a warning appears when the robust and reference values differ by more than 25%. Gaps are never filled, and a pool with too few returns shows "insufficient data".
* **Out-of-range time.** A zero-drift GBM Monte Carlo (15-minute steps, constant sigma) is shown next to a replay of 90 days of 1-hour candles that uses each candle's high and low. The replay needs at least 10 non-overlapping windows, otherwise it says "insufficient history".
* **Regimes.** US market hours are Monday to Friday 09:30 to 16:00 in America/New_York, with daylight saving handled. Weekend is Saturday and Sunday. Everything else is off-hours. A 30-minute return that straddles the 09:30 open or the 16:00 close belongs to neither and is reported as its own open/close transition row, with the market-hours sigma shown with and without it. Classification is by interval, not by endpoints. Exchange holidays are not modeled.

### Fee check

The pool page card "Fee check: measured on-chain vs modeled" compares two numbers over the same window of 5-minute candles:

* **MEASURED:** the realized LP fee per unit of liquidity, from the change in `fee_growth_global_a/b` between stored samples, converted to quote units.
* **MODEL ESTIMATE:** base fee x (1 - protocol share) x the window's volume / `L_eff`.

Their ratio is shown. On a static-fee pool a ratio near 1 means the effective-liquidity reconstruction reproduces what the chain paid, so it validates `L_eff`. On an adaptive pool the ratio also contains the fee multiplier, so it cannot be read as an `L_eff` check alone. Windows under 6 hours are labeled "window too short" and are informational only; under 10 minutes nothing is computed.

The on-chain window needs about 6 hours of server uptime to accumulate. Samples persist across restarts in `LVR_STATE_DIR` (default `~/.lvr-shield`, retained for 8 days). Early in a deployment, adaptive pools use the Orca public API fallback or the flagged base fee.

### Data-quality guards

Each pool carries visible flags, computed from the data behind its numbers. A flag never changes or hides a number. Pools with a bad flag are ranked below all other pools when the board is sorted by net yield. Thresholds are in `src/lib/dataQuality.ts`.

| Flag | What is compared | Warn | Bad |
|---|---|---|---|
| Stale candles | Age of the newest 5-minute candle's close | above 30 min | above 2 h |
| Price gap | CoinGecko pool price against on-chain price | above 50 bps | above 200 bps |
| Volume mismatch | CoinGecko `h24` volume against the sum of 5-minute candles over 24h | above 15% | above 40% |
| Turnover | 24h volume / TVL | above 5x | above 10x |
| Low TVL | Pool TVL | below 25,000 USD | none |
| Sigma outliers | Sigma with all returns against sigma without the top 0.1% of returns (headline sigma unchanged) | above +15% | above +40% |
| Coverage | Share of the 288 five-minute intervals of the last 24h that have a candle | below 90% | none |

## Measured versus model

The badge on every field in the app follows this table.

| Field | Badge | Source |
|---|---|---|
| Pool TVL, 24h volume, 24h price change | MEASURED | CoinGecko pool endpoint |
| Base fee, protocol fee, fee tier index seed (static or adaptive) | MEASURED | Whirlpool account |
| Current adaptive fee component (adaptive pools, instantaneous) | MEASURED | Oracle account, via Orca's published formula |
| Realized fee per unit of liquidity over the window (fee check) | MEASURED | Whirlpool account `fee_growth_global_a/b` at stored samples |
| Pool price (on-chain), active tick, tick spacing, active liquidity `L_now` | MEASURED | Whirlpool account |
| CoinGecko pool price | MEASURED | CoinGecko pool endpoint |
| CoinGecko Global Multi-Venue / Multi-Issuer Reference Price, venue and issuer counts | MEASURED | `/rwas/{id}/tickers`, `/simple/price` |
| Divergence now, 24h, by regime | MEASURED | Pool candles and on-chain price against the reference |
| Same-pair sibling TVL and volume (when CoinGecko indexes the pool), base fee, active liquidity | MEASURED | CoinGecko `pools/multi`, Whirlpool accounts |
| Position range, state, token amounts, uncollected fees | MEASURED | Whirlpool and tick accounts, Orca SDK quotes |
| Wallet balances | MEASURED | Solana RPC |
| Transaction simulation result and logs | Live chain state, not a forecast | `simulateTransaction` |
| Sigma (robust, 60m, naive 5m, reference series) | MODEL INPUT | Estimated from measured candles |
| Effective liquidity `L_eff` | MODEL ESTIMATE | Reconstructed from tick arrays and candles |
| Effective fee `f_eff` (adaptive pools) | MODEL ESTIMATE | From the on-chain window, else Orca's public 24h average, else the base fee as a lower bound; the source is named next to it |
| Modeled fee per unit of liquidity over the window (fee check) | MODEL ESTIMATE | Base fee x window volume / `L_eff` |
| Fee APR, LVR drag, net yield, dilution | MODEL ESTIMATE | Formulas above |
| Breakeven sigma, breakeven volume, volume coverage | MODEL ESTIMATE | Formulas above |
| Active-liquidity LVR per day | MODEL ESTIMATE | `sigma^2 * L * sqrt(P) / 4` |
| Out-of-range time, simulated and replayed | MODEL ESTIMATE | Monte Carlo; replay of recorded candles |
| Regime table (sigma, volume, fee APR, LVR drag, net yield by regime) | MODEL ESTIMATE | Regime split of the model |
| Position model net yield, what-if values | MODEL ESTIMATE | Board model applied to the position's range; liquidity formula |
| Stress planner outputs | MODEL ESTIMATE | Model under named scenarios |

## Setup and running from scratch

**Prerequisites:** Node.js 20 or newer (developed on Node 24), npm, a **CoinGecko Pro or Analyst API key**, and a Solana mainnet RPC URL.

* The CoinGecko key must work against the pro host. The app sends it as `x-cg-pro-api-key` to `https://pro-api.coingecko.com/api/v3`, and `/rwas/*` and `top_holders` are paid endpoints. A free Demo key fails with 401. The hackathon Analyst key works.
* The public `https://api.mainnet-beta.solana.com` works for reading but rate-limits bursts; a dedicated endpoint (Helius, for example) is better.

```bash
git clone https://github.com/Rachasumanth/lvr-shield.git
cd lvr-shield
npm ci
cp .env.example .env.local     # then edit .env.local: set COINGECKO_API_KEY
npm run dev                    # http://localhost:3000
```

Environment variables (server-side only, never `NEXT_PUBLIC_`; `.env.local` is git-ignored):

| Variable | Meaning |
|---|---|
| `COINGECKO_API_KEY` | Your CoinGecko Pro or Analyst key. Required. Without it `/api/health` returns 503 and the board cannot load. |
| `COINGECKO_BASE_URL` | Defaults to `https://pro-api.coingecko.com/api/v3`. |
| `SOLANA_RPC_URL` | Solana mainnet RPC endpoint. Defaults to the public endpoint. |
| `LVR_STATE_DIR` | Directory for persisted fee-growth samples. It must be writable and must not be inside the application directory or a directory that deploys delete. Default: `$HOME/.lvr-shield`, else a temp directory. A directory inside the app's working directory is refused. |
| `LVR_BACKGROUND` | Set to `1` to run the background loops in `npm run dev`. They start automatically when `NODE_ENV=production` (`next start`). |
| `LVR_PREWARM_MIN` | Minutes between background board rebuilds, clamped to 5 to 15. Default 15. |

`.env.example` lists the first three. The other three are optional.

Background work (`src/instrumentation.ts`, production or `LVR_BACKGROUND=1`): a 60-second fee-growth sampler (one `getMultipleAccounts` call for all curated pools) and a stale-while-revalidate board pre-warm. Visitors are served the last good board immediately; the rebuild happens in the background. Without the background loops the board is built on the first request and samples are recorded only when pools are read.

`GET /api/health` reports the configuration, the sampler status, fee-growth sample counts, the board's refresh age and last error, upstream status and a data-quality summary. It returns 503 when the CoinGecko key is missing or three board refreshes in a row failed, and 200 otherwise. Warnings (a stale sampler, pools with bad data-quality flags, a state directory that is not writable) do not change the status. Add `?deep=1` for a live CoinGecko `/ping` probe.

Commands:

| Command | What it does |
|---|---|
| `npm run dev` | Development server. |
| `npm test` | Unit tests (Vitest). No keys or network needed. |
| `npm run typecheck` | TypeScript check. |
| `npm run build && npm start` | Production build and server on port 3000. |
| `npm run verify:pools` | Re-verifies the candidate pools against live CoinGecko and chain data and **overwrites** `data/pools.json` and `data/verification-report.json`. Needs `.env.local`. Makes many API calls. |
| `npm run test:model-checks` | Model checks: formula against a discrete simulation, range-width invariance for an infinitesimal position, estimator on noisy synthetic data, plus live read-only checks on SOL/USDC. Needs a `.env.local` file to exist; the live checks are skipped when the variables are empty. |

### Deploying on a plain Linux host

The app is a standard Next.js server. Run `next start` behind a reverse proxy. No secrets appear below; put them in a root-owned environment file. Run one instance: the caches, the rate limiter and the board state live in process memory, and a second instance would write the same sample files.

```bash
# as a deploy user, in /opt/lvr-shield
npm ci && npm run build
sudo install -m 600 -o root -g root /dev/null /etc/lvr-shield.env
sudo editor /etc/lvr-shield.env       # add the variables, values omitted here
```

`/etc/lvr-shield.env`:

```
COINGECKO_API_KEY=
COINGECKO_BASE_URL=https://pro-api.coingecko.com/api/v3
SOLANA_RPC_URL=
LVR_STATE_DIR=/var/lib/lvr-shield
# LVR_PREWARM_MIN=15
```

Fill in the empty values on the host.

`/etc/systemd/system/lvr-shield.service`:

```ini
[Unit]
Description=LVR Shield (Next.js)
After=network-online.target

[Service]
User=lvr
WorkingDirectory=/opt/lvr-shield
EnvironmentFile=/etc/lvr-shield.env
Environment=NODE_ENV=production
StateDirectory=lvr-shield
ExecStart=/usr/bin/npm start -- -H 127.0.0.1 -p 3000
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

`StateDirectory=lvr-shield` makes systemd create `/var/lib/lvr-shield` for the service user. Keep `LVR_STATE_DIR` outside the release directory: a deploy that replaces `/opt/lvr-shield` (for example `rsync --delete`) would erase the samples and restart the 6-hour accumulation.

`/etc/caddy/Caddyfile` (Caddy obtains the TLS certificate automatically):

```
lvr.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:3000
}
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now lvr-shield
sudo systemctl reload caddy
curl https://lvr.example.com/api/health
```

The rate limiter keys on the first hop of `X-Forwarded-For`, which Caddy sets. Serve the app only through the proxy.

## Tests and verification

`npm test` runs the unit tests in `tests/`:

| Area | Files | Covers |
|---|---|---|
| Model | `lvr.test.ts`, `robust.test.ts`, `liquidity.test.ts`, `sizing.test.ts` | LVR formula against a discrete simulation, out-of-range composition, annualization, the robust estimator on noisy synthetic data, reference cross-check flag, replay against Monte Carlo, effective liquidity (hand-computed cases, stability across tick crossings), size-aware formulas, range-width behavior for infinitesimal and finite positions |
| Fees | `adaptive-fee.test.ts`, `fee-growth.test.ts` | Adaptive detection from real account bytes, the Oracle fee formula, the effective-fee fallback chain and clamp, fee-growth wraparound and units, fee-check window rules |
| Data quality | `data-quality.test.ts`, `health-dq.test.ts` | Every flag at its thresholds, the outlier trim, bad-flag rows ranked last and never hidden |
| Regimes and siblings | `regime-transition.test.ts`, `siblings.test.ts`, `siblings-compare.test.ts` | Interval classification and the transition bucket, PDA derivation and candidate validation against real account bytes, ranking and CoinGecko pricing |
| Positions | `positions-state.test.ts`, `positions-whatif.test.ts`, `positions-shape.test.ts`, `positions-api.test.ts` | Range state, orientation, what-if values against the Orca SDK amounts, response shape and cache, owner validation, rate-limit wiring |
| Server | `state-store.test.ts`, `sampler.test.ts`, `background-health.test.ts`, `board-swr.test.ts`, `candles5m.test.ts`, `model-api.test.ts` | Persistence and retention, the sampler, background loops, `/api/health`, stale-while-revalidate, incremental candles, request validation and quantization |
| Staging and safety | `stage-decode.test.ts`, `wallet-guard.test.ts`, `stage-ratelimit.test.ts`, `stage-scrub.test.ts` | Anchor discriminators, transaction decoder, simulation errors, every condition of the send guard, the rate limiter, RPC URL and key scrubbing |

To reproduce: `npm ci && npm test && npm run typecheck`. For the live checks add `.env.local` and run `npm run test:model-checks`. The pool curation evidence is in `data/verification-report.json`.

**Curation.** The 15 served pools were chosen from 23 verified candidates. All 23 passed the checks in `scripts/verify-pools.ts` (5-minute candle coverage, no bad ticks, reference coverage, divergence sanity, minimum TVL and volume), so none was excluded for failing them. The served set is a hand-picked balance of 8 SPL pairs and 7 tokenized stocks, capped by the CoinGecko credit budget. It was not chosen by size or liquidity. The other 8 are listed under `selection` in `data/verification-report.json`, with the note that no pool-specific defect was recorded for them. The candidate list was collected by hand and the pools were verified once, on 2026-12-10; the app does not re-verify them at runtime. Pools that were already dead or drained before that date were never candidates, so the board describes survivors and says nothing about pools that failed.

## Known limits and honest caveats

* **Model assumptions.** Zero-drift GBM with constant sigma. The liquidity distribution of the last 24 hours is assumed equal to today's. Fee income uses a single day of volume. Even after robust estimation, microstructure noise remains in sigma, more so on thin pools.
* **`L_eff` is a reconstruction,** not an observation: it assumes each candle's volume is spread evenly over the ticks between its low and high, and that the last 24 hours had today's liquidity distribution. When too little data supports it, the app says "insufficient liquidity data" instead of showing a number.
* **Effective fee.** When the fee comes from Orca's public API, it is a 24-hour average applied to every regime. Adaptive fees are higher in volatile periods, so off-hours rows can be overstated and market-hours rows understated. The on-chain source needs 6 hours of uptime and also absorbs any `L_eff` error. If neither source is available, fee APR on an adaptive pool is a lower bound and is marked.
* **Position size.** Size-aware figures assume the pool's volume does not change when you deposit and that your liquidity sits on the ticks that traded. The regime table, the sibling table and the My positions model are infinitesimal-position figures.
* **Data-quality flags are heuristics** with thresholds chosen for this project. They show where to look and do not prove an input right or wrong.
* **LVR is not total inventory risk.** It excludes impermanent loss versus holding, token price risk, smart-contract risk, MEV and gas.
* **Monte Carlo and replay can differ.** The simulation uses today's sigma, a 15-minute grid and no fat tails; the replay covers up to 90 days of real history with overlapping windows. The pool page prints the replay window's own sigma to separate the two effects.
* **Siblings.** Thin sibling pools (24h volume under 10,000 USD) are flagged unreliable. Pools CoinGecko does not index are shown as on-chain only, with no volume and no yield. At most 5 siblings are shown.
* **Tokenized-stock reference price** is a CoinGecko aggregate over several issuers and venues. It is **not** an NYSE or NASDAQ spot feed. Holidays and early closes are not modeled: a holiday is treated as a normal weekday.
* **My positions.** No gain or loss since entry (the cost basis is not on-chain). Uncollected fees exclude rewards and Token-2022 transfer fees. The model net yield is for curated pools only and does not apply the position's own dilution. Bundled positions are listed but cannot be staged.
* **Nothing has been sent on mainnet.** The close-position transaction was built and simulated with a real public wallet as fee payer (`err: null`) and the funded-wallet open-position simulation succeeded when tested, but the author has no funds, so no transaction from this app has been sent. The send guard is unit-tested. The sign-and-send path through a real wallet has not been exercised end to end.
* **Funded public wallet simulation** is a read-only demo of the program logic. It is not your wallet and does not unlock sending.
* **Curated set.** Only the pools in `data/pools.json` are served (SPL pairs and tokenized stocks on Orca). Meteora and Raydium are not covered.
* **Orca public API dependency.** The adaptive-fee fallback and cross-check use Orca's public API, which is not part of CoinGecko or Solana RPC. It fails soft.

## Built during the hackathon

The whole project was built inside the Long Tail hackathon window (1 to 15 December 2026): the code, the curated pool list, the methodology and the tests. It is not an existing project with a new feature. The repository history starts on 10 December 2026 (first commit `6a84b43`, 13:36 UTC) and, when this was written, the latest code commit was `d7c5879` on 11 December 2026 (10:54 UTC). There is no earlier history. The adaptive-fee model, the fee check, position-size-aware yield, the data-quality guards, My positions, PDA-derived siblings and the open/close regime bucket were all added after the first working version, in that history.

## Security

* **Keys stay on the server.** The CoinGecko key and the RPC URL are read from environment variables in server code only. Nothing is `NEXT_PUBLIC_`, so no key is in the client bundle. `.env.local` is git-ignored; `.env.example` contains placeholders only.
* **Secret scrubbing.** Upstream error messages are stripped of the RPC URL, `api-key=` parameters and CoinGecko keys before they reach a client or a log.
* **Rate limiting.** A per-IP limit of 20 requests per minute (shared across the routes below) and a global ceiling of 240 per minute protect the RPC and CPU-heavy routes. It applies to `/api/stage`, `/api/stage/simulate`, `/api/balances`, `/api/positions` (and `/api/positions/sol`), `/api/plan`, and `/api/pools/{address}` when a custom `lo`, `hi` or `horizon` is passed. Inputs for those custom requests are quantized so they cannot create unbounded cache entries or Monte Carlo runs. The board (`/api/pools`), the default pool view, `/api/pools/{address}/compare` and `/api/health` are not rate limited. They rely on caching: the board is served from one cached snapshot, and the pool and comparison reads are cached per pool for 60 seconds and accept only curated pool addresses.
* **Input validation.** Pool addresses must be in the curated list. Wallet and mint addresses must be valid base58 public keys. Numbers are range-checked and request bodies are size-limited. The client never supplies transaction bytes; the server rebuilds the transaction.
* **No custody.** No private key is stored or used on the server, and no transaction is signed or sent by the server.

## Attribution and disclaimer

Powered by CoinGecko. Market data from the CoinGecko API; CoinGecko owns the API and bears no liability for this app.

**Not financial advice.** Estimates are model outputs under stated assumptions. You are responsible for any decision or transaction.
