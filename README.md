# LVR Shield

**An LP risk board for Orca Whirlpools on Solana: it shows what a pool's fee APR hides, the loss-versus-rebalancing (LVR) that arbitrageurs take from liquidity providers, and nets one against the other.**

* Live app: https://lvr-shield.100-49-174-38.sslip.io
* Repository: https://github.com/Rachasumanth/lvr-shield
* Demo video (up to 3 minutes): `<DEMO_VIDEO_URL>`
* Built for the Long Tail hackathon, Trading & Financial Markets track (CoinGecko API + Solana).

![Pool board ranked by modeled net yield, with MEASURED and MODEL ESTIMATE column groups](docs/screenshots/board.png)
![Pool page for one Orca Whirlpool: measured data, model output, volatility estimators and out-of-range time](docs/screenshots/pool.png)
![Tokenized-stock regime table: net yield in US market hours versus off-hours and weekend](docs/screenshots/regime.png)
![Transaction staging: decoded instructions, simulation logs and the guarded sign-and-send button](docs/screenshots/staging.png)

Powered by CoinGecko. Price and market data from the CoinGecko API.

## The problem and the thesis

A pool page shows a fee APR. A concentrated-liquidity position also pays a cost that no page shows: every time the market price moves, arbitrageurs trade against the pool at a stale price and the liquidity provider (LP) sells low and buys high relative to a portfolio that simply rebalanced at market prices. That cost is LVR. It grows with the square of volatility, so it weighs most on volatile long-tail pools. Tokenized stocks add a twist: they trade around the clock on Solana while their reference market is closed for most of the week.

The board nets the two: **net yield = fee APR minus modeled LVR drag**, for every curated pool. What it shows, honestly:

* For most curated pools the net yield is negative. A few are positive. Read the live board for the current split.
* **Range width scales the size of the net yield, not its sign.** In this model the ratio of fee APR to LVR drag does not depend on the range (derivation in [docs/METHODOLOGY.md](docs/METHODOLOGY.md#4-why-range-width-cannot-flip-the-sign)). A narrower range makes a negative number more negative and a positive number more positive. The app makes no claim that a range choice can turn a losing pool into a winning one.
* **What does change the sign:** the pool and its fee tier, the trading volume, the volatility (sigma), and for tokenized stocks the regime (US market hours versus off-hours and weekend).

## What you can do in the app

| Feature | Where | What it does |
|---|---|---|
| Board ranked by net yield | `/` | All curated pools in one table, sorted by modeled net yield (also by volume coverage, TVL, 24h volume). Column groups are labeled **MEASURED** and **MODEL ESTIMATE**. |
| Pool page | `/pool/{address}` | A MEASURED card and a MODEL ESTIMATE card side by side, for the default hypothetical position of plus or minus 10% around the current price. |
| Formula & Inputs drawer | pool page | The formula, units, price, active tick bounds, liquidity, volatility estimators, assumptions, the algebra for breakeven volume, and the raw CoinGecko JSON fields behind each number. |
| Breakeven sigma, breakeven volume, volume coverage | board and pool page | The volatility and the daily volume at which fees equal LVR, and the ratio of actual 24h volume to breakeven volume. Neither breakeven depends on range width. |
| Fee-tier comparison | pool page | Same-pair Orca pools found through CoinGecko's top-pools-per-token endpoint, with the fee tier read on-chain, run through the same model at the same range. Read-only. Pools with very thin volume are flagged unreliable. |
| Volatility estimators | pool page | The robust sigma next to the 60-minute cross-check, the noisy raw 5-minute value and the CoinGecko reference-series value, with a warning when robust and reference differ by more than 25%. |
| Regime split | tokenized-stock pools | Sigma, volume, fee APR, LVR drag and net yield for US market hours versus off-hours plus weekend (and weekday off-hours and weekend separately), plus pool-versus-reference divergence by regime. |
| Out-of-range time | pool page | Monte Carlo simulation next to a replay of the pool's recorded history, with window counts. The replay says "insufficient history" instead of showing a number when it has fewer than 10 non-overlapping windows. |
| Stress planner | pool page | Your own range and horizon under named scenarios: sigma x2 and x3, price moves of 10% and 25%, and a crash with high volatility. |
| Wallet connect | header | Wallet Standard connect (Phantom, Solflare, any compliant wallet). |
| Transaction staging | pool page | Open-position and close-position transactions built server-side and unsigned, decoded into a readable instruction list, simulated against live mainnet state, with the program logs shown. |
| Guarded sign and send | pool page | The button enables only when the guard passes; the transaction is signed and sent by your wallet. See [How Solana is used](#how-solana-is-used). |

## How CoinGecko API is used

CoinGecko is the data source for everything except the on-chain pool state. The app does not work without it: sigma, volume, TVL and the reference prices all come from these calls (`src/lib/coingecko.ts`, `reference.ts`, `compare.ts`, `walletDemo.ts`).

| Endpoint | What it provides | Metric it drives |
|---|---|---|
| `GET /onchain/networks/solana/pools/multi/{addresses}` | TVL (`reserve_in_usd`), 24h volume (`volume_usd.h24`), quote token USD price, pool price, creation time, for up to 30 pools per call | Board rows, volume converted to quote units for fee APR, breakeven volume and volume coverage |
| `GET /onchain/networks/solana/pools/{address}?include=base_token,quote_token` | The same fields for one pool, plus token objects with `coingecko_coin_id` | Pool page; mapping each pool token to a CoinGecko coin id when curating pools |
| `GET /onchain/networks/solana/pools/{address}/ohlcv/minute?aggregate=5&currency=token` | 7 days of 5-minute candles in quote-token units, with volume in quote units | Robust sigma, naive 5m sigma, regime sigma and volume, 24h divergence against the reference |
| `GET /onchain/networks/solana/pools/{address}/ohlcv/hour?aggregate=1&currency=token` | 90 days of 1-hour candles with highs and lows | Out-of-range replay |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | A token's top pools, paged | Same-pair, other-fee-tier comparison |
| `GET /rwas/{id}/tickers` | Per-venue prices and volumes for a tokenized stock, with stale and anomaly flags | Reference price of tokenized stocks (volume-weighted over live venues), venue and issuer counts |
| `GET /rwas/{id}/market_chart` | Reference price series (5-minute points at 1 day, hourly at 7 days) | Sigma cross-check, pool-versus-reference divergence, regime divergence |
| `GET /coins/{id}/market_chart` | Reference price series for SPL tokens | Same, for non-stock pools |
| `GET /simple/price` | Live USD prices for the tokens in the curated pools, in one call | Live reference price, quote token USD price |
| `GET /onchain/networks/solana/tokens/{mint}/top_holders` | Largest holders of a token | Candidate wallets for the "simulate as a funded public wallet" demo (hints only; balances are re-checked on-chain) |

**Plan and budget.** The app runs on a CoinGecko Analyst plan key (hackathon access, 500 requests per minute). The key lives only on the server and is sent in the `x-cg-pro-api-key` header by the Next.js API routes. Responses are cached in process: live pool data 45 s, 5-minute candles 5 min, 1-hour candles 60 min, reference series and sibling pools 5 min. Concurrent requests for the same key share one upstream call, and a throttle spaces upstream calls 125 ms apart, so public traffic stays far below the plan limit. The board loads all pools with one multi-pool call and a bounded number of candle and reference calls per pool.

**Attribution.** "Powered by CoinGecko" links to CoinGecko in the header and in the footer of every page. The footer also states that reference prices are a CoinGecko aggregate, not an exchange quote.

## How Solana is used

* **On-chain pool state.** For every pool the server reads the Whirlpool account with `getAccountInfo`: price (`sqrtPrice`), current tick, tick spacing, active liquidity `L`, fee rate and protocol fee rate. The account owner is checked against the Whirlpool program. The fee tier is read here because CoinGecko lists no fee tier for Orca pools. The Whirlpool tick arrays are read to rebuild the liquidity profile used for the fee side (see Methodology).
* **RPC.** `SOLANA_RPC_URL` is a server-side setting. The live deployment uses a Helius endpoint; the URL and key are never sent to the browser, and error messages are scrubbed of them.
* **Transaction building.** Open-position and close-position transactions are built server-side with `@orca-so/whirlpools` and `@solana/kit`. The owner is a no-op signer, so the user's signature slot stays empty. The only key used on the server is the single-use position-NFT mint keypair generated for each open-position request; it is not a user key.
* **Simulation.** The server calls `simulateTransaction` (signature verification off, recent blockhash replaced, confirmed commitment). It is read-only. Two modes: as your own connected wallet, or as a funded public wallet (a demo mode, below).
* **Decoding.** The transaction is decoded into programs, instruction names (Anchor discriminators for the Whirlpool program), labeled accounts and, on failure, the decoded error. The program logs are shown as returned.
* **Wallet Standard.** The browser connects through Wallet Standard (`@wallet-standard/app`, so Phantom, Solflare and others register themselves) and uses `solana:signAndSendTransaction`.
* **Signing and sending happen only in your wallet.** The server never holds a key, never signs for you and never sends a transaction. The signed transaction never passes through the server.

**Guard.** "Sign & send" is enabled only when all of these hold (`src/lib/walletGuard.ts`):

1. A wallet is connected and supports sign-and-send.
2. The latest simulation was run as that connected wallet, not as a preview address and not as the demo wallet.
3. The inputs (pool, range, amount, slippage, position mint) have not changed since that simulation.
4. The simulation succeeded.
5. The wallet's balances are loaded and cover the token maximums and the SOL for fees and rent, with the exact shortfall shown otherwise.

Clicking the button opens a confirmation dialog. Only after you confirm does the app rebuild the transaction, simulate it again with a fresh blockhash and open your wallet, which shows the transaction, signs and submits it. Nothing is sent automatically.

**Funded public wallet demo.** A visitor without funds can still see the Orca program logic succeed. The server finds a real mainnet wallet that holds enough SOL and both pool tokens (candidates from CoinGecko top holders and recent pool activity, all re-verified on-chain) and simulates the same transaction as that wallet. It is read-only. The demo transaction is not returned in signable form and never unlocks the send button.

**Position close.** The close-position flow (a "protective exit") takes the position NFT mint and builds the Orca SDK's close-position instructions. See the caveats below.

## Methodology summary

Full derivations are in [docs/METHODOLOGY.md](docs/METHODOLOGY.md). `P` is quote per base, `sigma` is annualized, `L` is liquidity in real units, `f` is the LP fee (on-chain fee rate times one minus the protocol share), `Vq` is the yearly quote-token volume (24h volume times 365), and `v` is the value of one unit of position liquidity in the chosen range.

```
LVR rate                = sigma^2 * L * sqrt(P) / 4                (Milionis, Moallemi, Roughgarden, Zhang 2022)
position value          V(P) = ell * (2*sqrt(P) - P/sqrt(Pb) - sqrt(Pa))
fee per unit liquidity  F = f * Vq / L_eff                         (fee side: effective liquidity)
LVR per unit liquidity  R = sigma^2 * sqrt(P) / 4
fee APR = F / v         LVR drag = R / v         net yield = (F - R) / v
breakeven sigma         sigma* = sqrt(4 * F / sqrt(P))
breakeven volume        V* = sigma^2 * L_eff * sqrt(P) / (4 * f)
volume coverage         Vq / V*  =  fee APR / LVR drag
full-range check        LVR / V = sigma^2 / 8
```

* **Fee side uses effective liquidity `L_eff`** reconstructed from the Whirlpool tick arrays: a volume-weighted harmonic mean of the liquidity profile over each 5-minute candle's price span, last 24 hours. The single-tick `L_now` is shown alongside, and a flag appears when they differ by more than 25%. The LVR side stays `sigma^2 * L * sqrt(P) / 4`.
* **Noise-robust sigma.** Squared 5-minute returns overstate variance because pool prices carry microstructure noise. The sigma used everywhere is a 30-minute subsampled realized variance averaged over 6 offsets of the 5-minute candles. A 60-minute version is shown as a cross-check and the naive 5-minute value is shown as noisy. A sigma computed from the CoinGecko reference series over the same window is shown too; a warning appears when the robust and reference values differ by more than 25%. Gaps are never filled, and a pool with too few returns shows "insufficient data".
* **Out-of-range time.** A zero-drift GBM Monte Carlo (15-minute steps, constant sigma) is shown next to a replay of 90 days of 1-hour candles that uses each candle's high and low. The replay needs at least 10 non-overlapping windows, otherwise it says "insufficient history".
* **Regimes.** US market hours are Monday to Friday 09:30 to 16:00 in America/New_York, with daylight saving handled. Weekend is Saturday and Sunday. Everything else is off-hours. Exchange holidays are not modeled.

## Measured versus model

The badge on every field in the app follows this table.

| Field | Badge | Source |
|---|---|---|
| Pool TVL, 24h volume, 24h price change | MEASURED | CoinGecko pool endpoint |
| Fee tier, protocol fee | MEASURED | Whirlpool account |
| Pool price (on-chain), active tick, tick spacing, active liquidity `L_now` | MEASURED | Whirlpool account |
| CoinGecko pool price | MEASURED | CoinGecko pool endpoint |
| CoinGecko Global Multi-Venue / Multi-Issuer Reference Price, venue and issuer counts | MEASURED | `/rwas/{id}/tickers`, `/simple/price` |
| Divergence now, 24h, by regime | MEASURED | Pool candles and on-chain price against the reference |
| Same-pair sibling TVL, volume, fee tier, active liquidity | MEASURED | CoinGecko token pools, Whirlpool accounts |
| Wallet balances | MEASURED | Solana RPC |
| Transaction simulation result and logs | Live chain state, not a forecast | `simulateTransaction` |
| Sigma (robust, 60m, naive 5m, reference series) | MODEL INPUT | Estimated from measured candles |
| Effective liquidity `L_eff` | MODEL ESTIMATE | Reconstructed from tick arrays and candles |
| Fee APR, LVR drag, net yield | MODEL ESTIMATE | Formulas above |
| Breakeven sigma, breakeven volume, volume coverage | MODEL ESTIMATE | Formulas above |
| Active-liquidity LVR per day | MODEL ESTIMATE | `sigma^2 * L * sqrt(P) / 4` |
| Out-of-range time, simulated and replayed | MODEL ESTIMATE | Monte Carlo; replay of recorded candles |
| Regime table (sigma, volume, fee APR, LVR drag, net yield by regime) | MODEL ESTIMATE | Regime split of the model |
| Stress planner outputs | MODEL ESTIMATE | Model under named scenarios |

## Setup and running from scratch

**Prerequisites:** Node.js 20 or newer (developed on Node 24), npm, a CoinGecko API key (the hackathon Analyst key works), and a Solana mainnet RPC URL. The public `https://api.mainnet-beta.solana.com` works for reading but rate-limits bursts; a dedicated endpoint (Helius, for example) is better.

```bash
git clone https://github.com/Rachasumanth/lvr-shield.git
cd lvr-shield
npm ci
cp .env.example .env.local     # then edit .env.local
npm run dev                    # http://localhost:3000
```

`.env.local` variables (server-side only, never `NEXT_PUBLIC_`; the file is git-ignored):

| Variable | Meaning |
|---|---|
| `COINGECKO_API_KEY` | Your CoinGecko API key. Required. |
| `COINGECKO_BASE_URL` | Defaults to `https://pro-api.coingecko.com/api/v3` (paid and Analyst keys). |
| `SOLANA_RPC_URL` | Solana mainnet RPC endpoint. Defaults to the public endpoint. |

Commands:

| Command | What it does |
|---|---|
| `npm run dev` | Development server. |
| `npm test` | Unit tests (Vitest). No keys or network needed. |
| `npm run typecheck` | TypeScript check. |
| `npm run build && npm start` | Production build and server on port 3000. |
| `npm run verify:pools` | Re-verifies the candidate pools against live CoinGecko and chain data and **overwrites** `data/pools.json` and `data/verification-report.json`. Needs `.env.local`. Makes many API calls. |
| `npm run test:model-checks` | Model checks: formula against a discrete simulation, range-width invariance, estimator on noisy synthetic data, plus live read-only checks on SOL/USDC. Needs a `.env.local` file to exist; the live checks are skipped when the variables are empty. |

### Deploying on a plain Linux host

The app is a standard Next.js server. Run `next start` behind a reverse proxy. No secrets appear below; put them in a root-owned environment file.

```bash
# as a deploy user, in /opt/lvr-shield
npm ci && npm run build
sudo install -m 600 -o root -g root /dev/null /etc/lvr-shield.env
sudo editor /etc/lvr-shield.env       # add the three variables, values omitted here
```

`/etc/lvr-shield.env`:

```
COINGECKO_API_KEY=<your key>
COINGECKO_BASE_URL=https://pro-api.coingecko.com/api/v3
SOLANA_RPC_URL=<your RPC url>
```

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
ExecStart=/usr/bin/npm start -- -H 127.0.0.1 -p 3000
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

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

The rate limiter keys on the first hop of `X-Forwarded-For`, which Caddy sets. Serve the app only through the proxy. The caches and the rate limiter live in process memory, so run one instance.

## Tests and verification

`npm test` runs the unit tests in `tests/`:

| File | Covers |
|---|---|
| `lvr.test.ts` | LVR formula against a discrete simulation, out-of-range composition and zero fees and LVR, net yield and breakeven, annualization with real elapsed time, seeded downtime simulation, divergence, regime boundaries across daylight saving, Whirlpool account decoding, tick and price math |
| `robust.test.ts` | Subsampled estimator on noisy synthetic data with a known sigma (naive 5-minute is biased upward, robust is close), gap handling, "insufficient data" states, reference cross-check flag, regime sigma and regime table, breakeven volume, range-width invariance, replay (high/low breaches, missing hours, the 10-window minimum) against Monte Carlo, divergence samples, sibling-pool validation |
| `stage-decode.test.ts` | Anchor instruction discriminators, transaction decoder, simulation error decoding |
| `wallet-guard.test.ts` | Every condition of the send guard, exact shortfall messages |
| `stage-ratelimit.test.ts` | Rate limiter: per IP, global ceiling, `X-Forwarded-For` |
| `stage-scrub.test.ts` | RPC URL and API keys removed from error messages |

To reproduce: `npm ci && npm test && npm run typecheck`. For the live checks add `.env.local` and run `npm run test:model-checks`. The pool curation evidence is in `data/verification-report.json`: every candidate with its pass or fail reasons and statistics. Candidates that failed the cleanliness checks were excluded, not approximated.

## Known limits and honest caveats

* **Model assumptions.** Zero-drift GBM with constant sigma. The liquidity distribution of the last 24 hours is assumed equal to today's. Fee income uses a single day of volume. Even after robust estimation, microstructure noise remains in sigma, more so on thin pools.
* **`L_eff` is a reconstruction,** not an observation: it assumes each candle's volume is spread evenly over the ticks between its low and high, and that the last 24 hours had today's liquidity distribution. When too little data supports it, the app says "insufficient liquidity data" instead of showing a number.
* **LVR is not total inventory risk.** It excludes impermanent loss versus holding, token price risk, smart-contract risk, MEV and gas.
* **Monte Carlo and replay can differ.** The simulation uses today's sigma, a 15-minute grid and no fat tails; the replay covers up to 90 days of real history with overlapping windows. The pool page prints the replay window's own sigma to separate the two effects.
* **Thin sibling pools are flagged unreliable.** Fee APR from a tiny volume sample is not meaningful.
* **Tokenized-stock reference price** is a CoinGecko aggregate over several issuers and venues. It is **not** an NYSE or NASDAQ spot feed. Holidays and early closes are not modeled: a holiday is treated as a normal weekday.
* **Close-position staging has not been tested against a live position.**
* **Funded public wallet simulation** is a read-only demo of the program logic. It is not your wallet and does not unlock sending.
* **No real mainnet send.** The author had no funds, so the app was not exercised with a real mainnet send. The send guard is unit-tested, and the Wallet Standard path was tested against a mock wallet and by simulation.
* **Curated set.** Only the pools in `data/pools.json` are served (SPL pairs and tokenized stocks on Orca). Meteora and Raydium are not covered.

## Built during the hackathon (from Dec 1)

The whole project was built inside the Long Tail hackathon window (1 to 15 December 2026): the code, the curated pool list, the methodology and the tests. It is not an existing project with a new feature. The repository history starts on 10 December 2026 (first commit `6a84b43`), so every commit is inside the window, and there is no earlier history.

## Security

* **Keys stay on the server.** The CoinGecko key and the RPC URL are read from environment variables in server code only. Nothing is `NEXT_PUBLIC_`, so no key is in the client bundle. `.env.local` is git-ignored; `.env.example` contains placeholders only.
* **Secret scrubbing.** Upstream error messages are stripped of the RPC URL, `api-key=` parameters and CoinGecko keys before they reach a client or a log.
* **Rate limiting.** The routes that call the RPC (`/api/stage`, `/api/stage/simulate`, `/api/balances`) allow 20 requests per minute per IP, with a global ceiling for all clients together.
* **Input validation.** Pool addresses must be in the curated list. Wallet and mint addresses must be valid base58 public keys. Numbers are range-checked and request bodies are size-limited. The client never supplies transaction bytes; the server rebuilds the transaction.
* **No custody.** No private key is stored or used on the server, and no transaction is signed or sent by the server.

## Attribution and disclaimer

Powered by CoinGecko. Market data from the CoinGecko API; CoinGecko owns the API and bears no liability for this app.

**Not financial advice.** Estimates are model outputs under stated assumptions. You are responsible for any decision or transaction.
