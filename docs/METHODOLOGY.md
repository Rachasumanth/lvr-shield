# LVR Shield: methodology

This document gives every formula the app uses, the derivations behind them, the data each input comes from, and the places where the model is weaker than it looks. It is written so that a reader can recompute any number on the board by hand. File names refer to the repository (`src/lib/lvr.ts`, `board.ts`, `regime.ts`, `regimeYield.ts`, `compare.ts`, `orca.ts`).

Every displayed number is either **MEASURED** (read from CoinGecko or the chain) or **MODEL ESTIMATE** (computed from measured inputs under the assumptions below). LVR is never a measured quantity.

Contents

1. [Notation and conventions](#1-notation-and-conventions)
2. [Loss-versus-rebalancing](#2-loss-versus-rebalancing)
3. [Concentrated-liquidity position value](#3-concentrated-liquidity-position-value)
4. [Why range width cannot flip the sign](#4-why-range-width-cannot-flip-the-sign)
5. [Fee model and effective liquidity L_eff](#5-fee-model-and-effective-liquidity-l_eff)
6. [Net yield, breakeven sigma, breakeven volume, volume coverage](#6-net-yield-breakeven-sigma-breakeven-volume-volume-coverage)
7. [Volatility estimator](#7-volatility-estimator)
8. [Out-of-range time: simulation and replay](#8-out-of-range-time-simulation-and-replay)
9. [Regimes for tokenized stocks](#9-regimes-for-tokenized-stocks)
10. [Cross-venue divergence](#10-cross-venue-divergence)
11. [Stress planner](#11-stress-planner)
12. [Data sources per input](#12-data-sources-per-input)
13. [Units and conventions](#13-units-and-conventions)
14. [Limitations](#14-limitations)
15. [How the model is checked](#15-how-the-model-is-checked)

## 1. Notation and conventions

| Symbol | Meaning |
|---|---|
| `P` | Price of the base token in quote-token units (quote per base). This is CoinGecko's orientation (`base_token_price_quote_token`). |
| `sigma` | Annualized volatility of `ln P`. |
| `L_now` | Active liquidity of the pool at the current tick, read from the Whirlpool account, in real units (section 13). |
| `L_eff` | Effective liquidity over the ticks traded in the last 24 hours, reconstructed from the Whirlpool tick arrays (section 5). |
| `L_fee` | The liquidity that divides fee income: `L_eff` in the current model. |
| `ell` | Liquidity of the hypothetical position (the user's, not the pool's). |
| `Pa`, `Pb` | Lower and upper price of the position, snapped to Whirlpool tick spacing. |
| `f` | LP fee rate: `feeRate x (1 - protocolFeeRate / 10000)`, both read on-chain. |
| `Vq` | Quote-token trading volume per year (24h volume converted to quote units, times 365). |
| `V(P)` | Value of a position at price `P`, in quote units. |

The price follows zero-drift geometric Brownian motion: `dP / P = sigma dW`. Every statement below is conditional on that assumption unless marked otherwise.

## 2. Loss-versus-rebalancing

Reference: Milionis, Moallemi, Roughgarden, Zhang, "Automated Market Making and Loss-Versus-Rebalancing", 2022 (arXiv:2208.06046).

LVR is the value an AMM liquidity provider loses to arbitrageurs relative to a self-financing portfolio that holds the same risky-asset amounts as the pool but trades them at the external market price. For a constant-function market maker whose holdings of the risky asset are `x*(P)`, the paper's instantaneous LVR rate (Theorem 1) under a geometric Brownian price is

```
LVR rate = (sigma^2 * P^2 / 2) * | dx*/dP |        (quote units per unit time)
```

A Whirlpool position with liquidity `ell` on `[Pa, Pb]` holds, while `P` is in range,

```
x(P) = ell * (1/sqrt(P) - 1/sqrt(Pb))        (base)
y(P) = ell * (sqrt(P) - sqrt(Pa))            (quote)
```

so `dx/dP = -(ell / 2) * P^(-3/2)` and

```
LVR rate = (sigma^2 * P^2 / 2) * (ell / 2) * P^(-3/2)
         = sigma^2 * ell * sqrt(P) / 4
```

For the whole active liquidity of the pool, replace `ell` by `L_now`. This is the locked formula of the app:

```
LVR rate = sigma^2 * L * sqrt(P) / 4           (quote units per year, sigma annualized)
```

Out of range the position holds one asset only, `dx/dP = 0`, so LVR is 0 (and so are fees). The formula does not depend on `Pa` and `Pb` while in range; only the position value in the denominator does.

The app does not change this formula. `scripts/model-checks.ts` and `tests/lvr.test.ts` compare it with a discrete simulation of the definition (the market-price value of the base the pool sold, minus the quote it received) and require agreement within 5% in range.

## 3. Concentrated-liquidity position value

For `Pa < P < Pb`, using the holdings above and `V = x P + y`:

```
V(P) = ell * (P/sqrt(P) - P/sqrt(Pb) + sqrt(P) - sqrt(Pa))
     = ell * (2*sqrt(P) - P/sqrt(Pb) - sqrt(Pa))
```

Below the range `V = ell (1/sqrt(Pa) - 1/sqrt(Pb)) P` (100% base). Above it `V = ell (sqrt(Pb) - sqrt(Pa))` (100% quote). `V` is continuous at both edges (checked in `scripts/model-checks.ts`). Write `V(P) = ell * v(P; Pa, Pb)`, where `v > 0` for any non-empty range and depends only on the price and the range.

**Full-range sanity check.** Let `Pa -> 0` and `Pb -> infinity`. Then `v -> 2*sqrt(P)` and

```
LVR / V = (sigma^2 * ell * sqrt(P) / 4) / (2 * ell * sqrt(P)) = sigma^2 / 8
```

This is the constant-product result in the LVR paper: a full-range pool loses `sigma^2/8` of its value per year to LVR. A concentrated range divides the same LVR by a smaller `V`, so its LVR drag is larger by the factor `2*sqrt(P) / v(P; Pa, Pb)`.

## 4. Why range width cannot flip the sign

Take a position with liquidity `ell` in range. Its income per year is `ell * f * Vq / L_fee` (section 5): it earns the share `ell / L_fee` of the pool's fees. Its LVR per year is `sigma^2 * ell * sqrt(P) / 4`. Divide both by `V = ell * v`:

```
fee APR   = (ell * f * Vq / L_fee) / (ell * v)  = (f * Vq / L_fee) / v
LVR drag  = (sigma^2 * ell * sqrt(P) / 4) / (ell * v) = (sigma^2 * sqrt(P) / 4) / v
net APR   = fee APR - LVR drag = [ f * Vq / L_fee  -  sigma^2 * sqrt(P) / 4 ] / v
```

Three consequences, all exact within the model:

1. `ell` cancels everywhere. Position size does not matter.
2. The ratio `fee APR / LVR drag = 4 * f * Vq / (sigma^2 * L_fee * sqrt(P))` contains no `Pa` and no `Pb`. It is the same for a +/-2% range and a +/-50% range.
3. The sign of `net APR` is the sign of the bracket `f*Vq/L_fee - sigma^2*sqrt(P)/4`, which does not depend on the range. The range enters only through `v`, which scales the **size** of the net yield. A narrower range gives a smaller `v`, so it magnifies a positive net yield and a negative one by the same factor.

What does change the sign: the pool and fee tier (`f`, `L_fee`), the volume `Vq`, the volatility `sigma`, and the regime (because `sigma` and `Vq` differ by regime, section 9). Out of range both terms are 0, so net APR is 0 there; a wider range spends more time in range.

This holds inside the model. It assumes `Vq`, `sigma` and `L_fee` do not depend on where the user places the range, and that the position is small enough not to dilute its own fee share. `tests/robust.test.ts` and `scripts/model-checks.ts` assert that `fee APR / LVR drag` is identical (to 10 decimals in the unit test, 1e-9 in the script) at range half-widths from 2% to 99%, and that the sign of net yield is the same at every width while its magnitude shrinks as the range widens.

## 5. Fee model and effective liquidity L_eff

**Fee income per unit of position liquidity.** A swap that moves the price through an interval where the pool has liquidity `L(s)` (with `s = sqrt(P)`) trades quote volume `dy = L(s) ds` and pays fees `f * dy` to the liquidity in force. A position with liquidity `ell` at that tick receives the share `ell / L(s)`. So the fee income of a unit of position liquidity from a trade of quote volume `dq` that happens at liquidity `L` is `f * dq / L`.

**One-tick version.** If the 24h volume `Vq/365` had all been traded at the liquidity `L_now` of the current tick, the fee per unit liquidity per year would be `f * Vq / L_now`. This is a poor approximation, because the account's `liquidity` field is the liquidity of one tick. It jumps whenever the price crosses an initialized tick, so a fee APR computed from it can change between two reads even though nothing about the pool's trading has changed. A tick that holds most of the pool's liquidity at the moment may hold little a few ticks away, where yesterday's trades happened.

**Effective liquidity.** The fee side therefore uses `L_eff`, reconstructed from the Whirlpool tick arrays (`src/lib/liquidity.ts`, `src/lib/tickProfile.ts`).

1. *Rebuild the profile.* One `getMultipleAccounts` call reads the pool account and the tick arrays around the last 7 days of traded prices (at most 40 arrays), all at the same slot. The initialized ticks carry `liquidityNet`. Anchoring on the account's own `L_now` at the current tick and walking outward, `L(k) = L_now + sum of net(t)` for the ticks `t` between the current tick and `k` (with a sign flip below the current tick). Outside the fetched window `L` is held at the edge value. Two self-checks must pass or the result is "insufficient": the rebuilt profile reproduces `L_now` at the current tick, and `L` is never negative.
2. *Per candle.* For each 5-minute candle the ticks spanned are `floor(tick(low))` to `floor(tick(high))`. `L_h,c` is the harmonic mean of `L(k)` over those ticks. Ticks with no liquidity are excluded: no fees can be earned there.
3. *Combine.* Over the last 24 hours, candles are combined with their quote volume `q_c` as weight:

```
L_h,c = N_c / sum_{k in span_c, L(k) > 0} 1 / L(k)                    (N_c = number of ticks with L > 0)
L_eff = sum_c q_c / sum_c ( q_c / L_h,c )                             (volume-weighted harmonic combination)
```

`L_eff` is the single liquidity that would give the same fee per unit liquidity as the profile does.

**Why harmonic.** A swap that moves the price through tick `k` pays `f * dq` of fees to the liquidity `L(k)` in force. A unit of position liquidity at that tick takes the share `1 / L(k)`, so it earns `f * dq / L(k)`. If a candle's volume `q_c` is spread evenly over the `N_c` ticks it spans, the candle's fee per unit liquidity is `f * q_c * mean(1/L)`, and `mean(1/L)` is exactly `1 / L_h,c`. A harmonic mean weights thin zones more, which is right because fee per unit liquidity is largest where liquidity is thin. A tick is a constant step in `ln P`, so "evenly over the ticks" means evenly in log price.

**When it is reported as insufficient.** Fewer than 6 five-minute candles with volume in the last 24 hours, or less than 90% of that volume sitting on candles whose span has a defined `L_h,c`, or a failed self-check or an undecodable tick array. The app then says "insufficient liquidity data" and shows no `L_eff`.

**What the app shows.** `L_eff` and the single-tick `L_now` next to each other. A flag appears when `|L_eff / L_now - 1|` exceeds 25%. A candle's low-to-high span, not its path, defines the ticks, so a candle that moved up and down inside a narrow band counts only that band. The LVR side is unchanged: `sigma^2 * L * sqrt(P) / 4` for the whole active liquidity, and `sigma^2 * sqrt(P) / 4` per unit of position liquidity.

Other fee inputs:

* `f` comes from the Whirlpool account (`feeRate` in hundredths of a basis point, `protocolFeeRate` in basis points of the fee), not from CoinGecko: for Orca pools the CoinGecko `pool_fee_percentage` field is null.
* `Vq` is the CoinGecko `volume_usd.h24` of the pool, divided by the quote token's USD price (`quote_token_price_usd`), times 365.
* The liquidity distribution of the last 24 hours is assumed equal to today's, because historical tick arrays are not available from the current account state. Liquidity providers that entered or left during the day are not seen.

## 6. Net yield, breakeven sigma, breakeven volume, volume coverage

For a position in range (`Pa < P < Pb`), per year and per unit of position value:

```
fee per unit liquidity     F = f * Vq / L_fee
LVR per unit liquidity     R = sigma^2 * sqrt(P) / 4
fee APR                    = F / v
LVR drag                   = R / v
net yield                  = (F - R) / v            [MODEL ESTIMATE]
```

Out of range all three are 0.

**Breakeven sigma.** The volatility at which fees exactly pay for LVR, `F = R`:

```
sigma* = sqrt( 4 * F / sqrt(P) ) = sqrt( 4 * f * Vq / (L_fee * sqrt(P)) )
```

**Breakeven volume.** The yearly quote volume at which `F = R` at the current `sigma`:

```
f * V* / L_fee = sigma^2 * sqrt(P) / 4
V*             = sigma^2 * L_fee * sqrt(P) / (4 * f)
```

The board shows `V*` in USD per day: `V* / 365 x quote USD price`. Neither `sigma*` nor `V*` depends on the range.

**Volume coverage.**

```
coverage = Vq / V* = fee APR / LVR drag = 4 * f * Vq / (sigma^2 * L_fee * sqrt(P))
```

Coverage above 1x means the pool's fees cover its LVR at the current `sigma`. The 24h volume is a one-day sample, so coverage moves with the day's volume.

## 7. Volatility estimator

`sigma` is the input with the largest effect on the result, because LVR scales with `sigma^2`. A 30% overstatement of `sigma` overstates LVR by 69%.

### Why 5-minute returns are biased

Pool prices contain microstructure noise: bid/ask bounce, routing between pools, stale quotes. Model the observed log price as `ln P~_t = ln P_t + e_t`, where `e_t` is noise with variance `w^2`, independent of the price. A return over an interval `D` is `r~ = r + e_t - e_(t-D)`, so

```
E[ r~^2 ] = sigma^2 * D + 2 * w^2
```

Summing squared returns over a period `T` gives a variance rate of `sigma^2 + 2 * w^2 / D`. The bias term `2*w^2/D` shrinks as `D` grows: moving from 5-minute to 30-minute returns cuts it by a factor of 6, to 60-minute returns by 12. Sampling at 5 minutes uses the most data and carries the most noise.

**Observation from our own testing, not a general law.** On SOL/USDC over one week, the raw 5-minute estimate was about 1.3 times the 60-minute estimate and the CoinGecko reference-series estimate over the same week (155%, 118% and 116% annualized in that run). Because LVR goes with `sigma^2`, using the raw 5-minute number would have inflated LVR by about 1.7x for that pool. Other pools and weeks will differ; the app computes all of these for every pool, so a reader can check.

### The estimator

Subsampled realized variance (sparse sampling with an average over grid offsets; see Zhang, Mykland, Ait-Sahalia, "A Tale of Two Time Scales", JASA 2005, for the idea):

1. Take the 5-minute candle closes of the last 7 days. A candle opening at `t` provides the price at its close time `t + 300 s`.
2. Sampling interval `D = 30 min`. For each of the `k = D / 5min = 6` grid offsets, keep the closes whose close time is a multiple of `D` shifted by that offset.
3. Within each offset, form a log return only between **consecutive existing** grid points, divided by their real elapsed time `dt`. A missing candle is never filled; a return spanning more than 2 hours (`MAX_RETURN_GAP_SEC`) is discarded.
4. Pool over all offsets: `sigma^2 = (sum r^2 / sum dt) * seconds_per_year`, with `seconds_per_year = 365.25 * 86400`.
5. Require an average of at least 30 returns per offset (`MIN_RETURNS_PER_OFFSET`). Below that, the result is `NaN` and the UI says "insufficient data". It never shows a number.

Averaging over 6 offsets uses every 5-minute observation while each return spans 30 minutes, so noise enters at the 30-minute level. The pooled returns overlap, so they are not independent: the effective sample is about the "returns per offset" figure the app prints.

The app reports four values for every pool, all annualized:

| Estimate | Role |
|---|---|
| Robust 30m (6 offsets) | **Used** by the board, the model and the planner. |
| Cross-check 60m (12 offsets) | Shown; should be close to the 30m value. |
| Naive 5m | Shown as noisy, never used. |
| CoinGecko reference series | Shown; realized variance of consecutive returns of the reference price series over the same window (gap limit 3 h, at least 30 returns). |

**Reference cross-check flag.** The robust sigma is compared with the reference-series sigma: `robust / reference - 1`. When the absolute value exceeds 25% (`SIGMA_DIVERGENCE_FLAG`), a warning appears on the board and the pool page. The reference is an aggregate price, so the flag does not say which side is wrong. It says the pool price moves differently from the global price and the LVR figure deserves extra caution.

The estimator reduces the bias; it does not remove it. A 30-minute interval still carries `2*w^2/D` of noise variance, and thin pools with wide spreads keep a residual upward bias.

## 8. Out-of-range time: simulation and replay

Out-of-range time matters because the position earns nothing and takes no LVR there, and is fully in one asset. The app shows two independent estimates for the same horizon (default 7 days) and the same range, both expressed as a ratio to the entry price.

**Simulation (Monte Carlo).** Zero-drift geometric Brownian motion, constant `sigma` (the robust value), 15-minute steps (96 per day):

```
ln P_(t+dt) = ln P_t - sigma^2 * dt / 2 + sigma * sqrt(dt) * Z,    Z ~ N(0, 1)
```

The `-sigma^2*dt/2` term makes the price itself drift-free. A step counts as out of range if the price at the step end is at or beyond `Pa` or `Pb`. The generator is seeded (mulberry32), so the same inputs give the same output. The pool page uses 600 paths; the stress planner uses 400. Because the price is observed only on a 15-minute grid, brief excursions between grid points are missed, so the simulation slightly understates time out of range.

**Replay.** The same question answered with recorded data: 90 days of 1-hour pool candles (CoinGecko OHLCV), using each candle's **high and low**.

* A window starts at every hour. Its entry price `p0` is that hour's open, and its range is `[p0 * lo, p0 * hi]`, where `lo` and `hi` are the app's range divided by the current price.
* A candle touches an edge if `low <= a` or `high >= b`. The window counts a breach if any candle touches.
* Time out of range per candle: a candle lying entirely outside the range counts fully; a candle that straddles an edge counts as the fraction of its `[low, high]` span that lies outside (the price is assumed to occupy the span uniformly). Rigorous bounds are shown with the point estimate: the **lower bound** counts only candles entirely outside, the **upper bound** counts any candle that touches an edge.
* Hours with no trades have no candle. They are carried flat at the previous close; no price is invented.
* Windows start every hour, so they overlap. The independent sample size is `floor(lookback / horizon)`, shown as "non-overlapping". With fewer than 10 non-overlapping windows (`MIN_NON_OVERLAPPING_WINDOWS`), or history shorter than the horizon, the card says **insufficient history** and shows no number.

**Why the two can differ.**

1. The simulation uses today's `sigma`; the replay covers up to 90 days, whose realized `sigma` may be higher or lower. The pool page prints the replay window's own `sigma` and the simulation re-run at that value, so this effect can be separated from the rest.
2. Real prices have fat tails, volatility clustering and trends; the simulation has none.
3. The simulation observes the price every 15 minutes; the replay sees hourly highs and lows.
4. The uniform-occupancy rule for straddling candles is an approximation (hence the bounds).
5. Overlapping replay windows and a finite history make the replay noisy.

## 9. Regimes for tokenized stocks

Tokenized stocks trade 24/7 on Solana, but their reference market is open only part of the week. For pools in the tokenized-stock category the pool page splits the estimate by regime. A regime is computed from the timestamp alone, in `America/New_York` with daylight saving handled by `Intl`:

| Regime | Definition |
|---|---|
| US market hours | Monday to Friday, `09:30 <= local time < 16:00` |
| Weekday off-hours | Monday to Friday outside that window (includes pre-market and after-hours) |
| Weekend | Saturday and Sunday by New York calendar day |
| Off-hours + weekend | Union of the last two |

For each regime the app uses only data from that regime:

* **sigma_R**: the robust estimator of section 7, with a return counted only when both of its endpoints are in the regime.
* **Volume_R**: quote-token volume summed over the 5-minute candles whose midpoint falls in the regime, divided by the calendar seconds of that regime in the window, then annualized.
* **Fee APR, LVR drag, net yield**: sections 5 and 6 with `sigma_R` and `Volume_R`, the same range and the same liquidity.

The window is the last 7 days, or the time since pool creation if shorter. A regime needs at least 6 hours of calendar time and enough returns, or the row shows "insufficient data" with the reason. All rows, including "All hours", use the 7-day average volume so that they are comparable; the headline board number uses the 24h volume instead.

**Holidays are not modeled.** A weekday exchange holiday is treated as a normal weekday, so its 09:30 to 16:00 hours are labeled "market hours" although the exchange is closed. Early closes are not modeled either.

## 10. Cross-venue divergence

For each pool the app compares the pool price with the CoinGecko reference price, as a measured quantity:

```
divergence (bps) = (P_pool - P_ref) / P_ref * 10000
```

* **Now**: the on-chain pool price against the live reference price.
* **24h**: each 5-minute candle close (taken at the candle's close time) against the nearest 5-minute reference point within 10 minutes. At least 24 aligned samples are needed; otherwise the app shows "n/a".
* **By regime** (tokenized stocks): the 7-day candles against the hourly reference, nearest point within 30 minutes, at least 12 samples per row.

For tokenized stocks the reference is an aggregate across issuers and CEX/DEX venues, built from the `/rwas/{id}` endpoints. It is not an NYSE or NASDAQ price. A divergence outside US market hours can be a real premium or a stale reference.

## 11. Stress planner

For a chosen range and horizon the planner reruns the yield model under named scenarios: baseline, `sigma` x2 and x3, price -10%, +10%, -25%, +25%, and a crash of -40% with `sigma` x3. In each scenario:

* The price is shocked, and `sigma` multiplied; the in-range test, composition and `v` are recomputed at the shocked price.
* The pool's active liquidity is held constant (no migration of other LPs), and the volume is unchanged.
* "Value vs entry holdings" is `V(shocked P)` divided by the value of the entry token amounts held at the shocked price, minus 1.
* Out-of-range time is the Monte Carlo of section 8 from the shocked price, 400 paths, fixed seed.
* A shocked price outside the range is shown as "below-range" or "above-range": 100% of one token, 0 fees, 0 LVR.

## 12. Data sources per input

| Input | Source | Exact endpoint or read |
|---|---|---|
| Pool TVL | CoinGecko | `GET /onchain/networks/solana/pools/{address}` and `/pools/multi/{addresses}`, `reserve_in_usd` |
| 24h volume (USD) | CoinGecko | same, `volume_usd.h24` |
| Quote token USD price | CoinGecko | same, `quote_token_price_usd` |
| CoinGecko pool price | CoinGecko | same, `base_token_price_quote_token` |
| Pool creation time | CoinGecko | same, `pool_created_at` |
| Token to CoinGecko coin id (setup) | CoinGecko | same with `include=base_token,quote_token`, `coingecko_coin_id` |
| 5-minute candles, 7 days (`sigma`, regimes, divergence, volume by regime) | CoinGecko | `GET /onchain/networks/solana/pools/{address}/ohlcv/minute?aggregate=5&currency=token&include_empty_intervals=false&limit=1000&before_timestamp=...` |
| 1-hour candles, 90 days (replay) | CoinGecko | `GET /onchain/networks/solana/pools/{address}/ohlcv/hour?aggregate=1&currency=token&...` |
| Sibling pools of a pair | CoinGecko | `GET /onchain/networks/solana/tokens/{mint}/pools?page=n` |
| Reference price, tokenized stock | CoinGecko | `GET /rwas/{id}/tickers` (volume-weighted over non-stale, non-anomalous venues) |
| Reference series, tokenized stock | CoinGecko | `GET /rwas/{id}/market_chart?days=1` or `7` (`tokenized_prices`) |
| Reference series, SPL tokens | CoinGecko | `GET /coins/{id}/market_chart?vs_currency=usd&days=1` or `7` |
| Reference spot, quote and base USD | CoinGecko | `GET /simple/price?ids=...&vs_currencies=usd` |
| Top holders of a token (demo-wallet search hints only) | CoinGecko | `GET /onchain/networks/solana/tokens/{mint}/top_holders?holders=10` |
| Price, active tick, tick spacing, active `L`, fee rate, protocol fee rate | Solana RPC | `getAccountInfo` on the Whirlpool account, decoded in `orca.ts`; the account owner is checked against the Whirlpool program |
| Tick arrays (liquidity profile for `L_eff`) | Solana RPC | `getMultipleAccounts` on the pool account and its tick-array accounts, same slot |

CoinGecko reference series granularity, as observed in the responses: the RWA and coin charts return about 5-minute points for 1 day and hourly points for 7 days. The 7-day series is used for the sigma cross-check; the 1-day series for 24h divergence.

For a pool whose quote token is not USDC, the reference price of the base in quote terms is `ref_usd(base) / ref_usd(quote)`, with the quote series sampled at the nearest timestamp within 10 minutes. For USDC-quoted pools the base USD series is used directly.

## 13. Units and conventions

* **Price orientation.** `P` is quote per base, in CoinGecko's orientation. Orca fixes token A and token B by mint order. When Orca's token A is CoinGecko's quote token (the pool is "flipped"), the app inverts the Orca price: `P = 1 / p_orca`, and converts the range to ticks in Orca's orientation.
* **Price from the account.** `p_orca = (sqrtPriceX64 / 2^64)^2 * 10^(decA - decB)`; tick price `1.0001^tick * 10^(decA - decB)`.
* **Real liquidity.** `L_real = L_raw / 10^((decA + decB) / 2)`, so that `y = L_real * sqrt(P)` is in quote-token units.
* **Volume in quote units.** The OHLCV is requested with `currency=token`, so prices are quote per base and the volume `v` is in quote-token units. The sum of 24 hourly volumes was checked against `volume_usd.h24` on one pool.
* **Annualization.** `sigma` uses a 365.25-day year. Volume converted from a day to a year uses 365 in the board and the pool page; the regime table uses the 365.25-day year. The difference is 0.07%.
* **Fee rate.** `feeRate` is in units of 1e-6 (400 means 0.04%); `protocolFeeRate` is the share of the fee in basis points.
* **Ticks.** Positions are snapped outward to the pool's tick spacing, so the displayed range half-width differs slightly from the requested one.

## 14. Limitations

1. **Zero-drift GBM and constant sigma.** Real prices trend, jump and cluster. A trending market makes in-range time shorter and LVR heavier than the model says.
2. **L_eff is a reconstruction.** It assumes the liquidity distribution of the last 24 hours equals today's, and that each candle's volume is spread evenly over the ticks between its low and high. Neither is observed. Only the pool's current tick arrays are available, so liquidity that was added or removed during the day is invisible.
3. **One day of volume.** Fee income uses the 24h volume. One unusual day moves the result and the coverage ratio.
4. **Microstructure noise remains** after subsampling (section 7), more so in thin pools.
5. **LVR is not total risk.** It measures adverse selection against arbitrageurs. It excludes impermanent loss in inventory terms (the position's value change versus holding), token price risk, smart-contract risk, MEV and gas. The "value vs entry holdings" column in the planner is the inventory view.
6. **Fee share assumes a small position.** Dilution of the user's own fee share is ignored.
7. **Replay and simulation can disagree** (section 8). Both are estimates.
8. **Thin sibling pools are flagged** "thin: unreliable" when their 24h volume is under USD 10,000; fee APR from a tiny volume sample is not meaningful. A sibling whose own candles are too few borrows the pair's `sigma` from the curated pool, and says so.
9. **Reference price for tokenized stocks** is an aggregate over issuers and venues, not an exchange feed. Holidays and early closes are not modeled.
10. **Stage and simulation are not yield.** The transaction simulation uses live chain state and does not forecast any return.
11. **Curation.** Only pools in `data/pools.json` are served. Candidates that failed the cleanliness checks in `scripts/verify-pools.ts` (coverage of 5-minute candles, bad ticks, reference coverage, divergence sanity, minimum TVL and volume) were excluded, not approximated. `data/verification-report.json` has the per-pool results.

## 15. How the model is checked

* `tests/lvr.test.ts`: the formula, out-of-range composition, regime boundaries across daylight saving, Whirlpool account decoding.
* `tests/robust.test.ts`: the estimator against a series with known `sigma` and added noise (the 5-minute estimate is biased upward, the robust one is close), gap handling, insufficient-data states, range-width invariance, replay against Monte Carlo on synthetic data, regime table, sibling-pool validation.
* `npm run test:model-checks` (`scripts/model-checks.ts`): the same checks plus live read-only checks on SOL/USDC (on-chain price against CoinGecko, `sigma` estimates, replay and simulation, divergence). Needs `.env.local`.
