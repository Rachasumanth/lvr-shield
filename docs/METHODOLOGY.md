# LVR Shield: methodology

This document gives every formula the app uses, the derivations behind them, the data each input comes from, and the places where the model is weaker than it looks. It is written so that a reader can recompute any number on the board by hand. File names refer to the repository (`src/lib/lvr.ts`, `board.ts`, `sizing.ts`, `adaptiveFee.ts`, `feeGrowth.ts`, `dataQuality.ts`, `regime.ts`, `regimeYield.ts`, `compare.ts`, `siblings.ts`, `orca.ts`).

Every displayed number is either **MEASURED** (read from CoinGecko or the chain) or **MODEL ESTIMATE** (computed from measured inputs under the assumptions below). LVR is never a measured quantity.

Contents

1. [Notation and conventions](#1-notation-and-conventions)
2. [Loss-versus-rebalancing](#2-loss-versus-rebalancing)
3. [Concentrated-liquidity position value](#3-concentrated-liquidity-position-value)
4. [Position size and range width](#4-position-size-and-range-width)
5. [Fee model: effective liquidity, base and effective fee, fee check](#5-fee-model-effective-liquidity-base-and-effective-fee-fee-check)
6. [Net yield, breakeven sigma, breakeven volume, volume coverage](#6-net-yield-breakeven-sigma-breakeven-volume-volume-coverage)
7. [Volatility estimator](#7-volatility-estimator)
8. [Out-of-range time: simulation and replay](#8-out-of-range-time-simulation-and-replay)
9. [Regimes for tokenized stocks](#9-regimes-for-tokenized-stocks)
10. [Cross-venue divergence](#10-cross-venue-divergence)
11. [Stress planner](#11-stress-planner)
12. [Data-quality guards](#12-data-quality-guards)
13. [Same-pair sibling discovery](#13-same-pair-sibling-discovery)
14. [My positions](#14-my-positions)
15. [Data sources per input](#15-data-sources-per-input)
16. [Units and conventions](#16-units-and-conventions)
17. [Limitations](#17-limitations)
18. [How the model is checked](#18-how-the-model-is-checked)

## 1. Notation and conventions

| Symbol | Meaning |
|---|---|
| `P` | Price of the base token in quote-token units (quote per base). This is CoinGecko's orientation (`base_token_price_quote_token`). |
| `sigma` | Annualized volatility of `ln P`. |
| `L_now` | Active liquidity of the pool at the current tick, read from the Whirlpool account, in real units (section 16). |
| `L_eff` | Effective liquidity over the ticks traded in the last 24 hours, reconstructed from the Whirlpool tick arrays (section 5.1). |
| `L_fee` | The pool liquidity that divides fee income: `L_eff`. |
| `ell` | Liquidity of the hypothetical position (the user's, not the pool's). |
| `Pa`, `Pb` | Lower and upper price of the position, snapped to Whirlpool tick spacing. |
| `v` | Value of one unit of position liquidity in the range, in quote units: `v(P; Pa, Pb)` (section 3). |
| `f_base` | Base fee: the `feeRate` field of the Whirlpool account. |
| `f_eff` | Effective fee used by the model (section 5.2). Equal to `f_base` for static-fee pools. |
| `f` | LP fee rate: `f_eff x (1 - protocolFeeRate / 10000)`. `protocolFeeRate` is read on-chain. |
| `Vq` | Quote-token trading volume per year (24h volume converted to quote units, times 365). |
| `D`, `Dq` | Deposit in USD, and the same deposit in quote units (`D / quote USD price`). |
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

For the whole active liquidity of the pool, replace `ell` by `L_now`:

```
LVR rate = sigma^2 * L * sqrt(P) / 4           (quote units per year, sigma annualized)
```

Out of range the position holds one asset only, `dx/dP = 0`, so LVR is 0 (and so are fees). The rate does not depend on `Pa` and `Pb` while in range; only the position value in the denominator does.

`scripts/model-checks.ts` and `tests/lvr.test.ts` compare this formula with a discrete simulation of the definition (the market-price value of the base the pool sold, minus the quote it received) and require agreement within 5% in range.

## 3. Concentrated-liquidity position value

For `Pa < P < Pb`, using the holdings above and `V = x P + y`:

```
V(P) = ell * (P/sqrt(P) - P/sqrt(Pb) + sqrt(P) - sqrt(Pa))
     = ell * (2*sqrt(P) - P/sqrt(Pb) - sqrt(Pa))
```

Below the range `V = ell (1/sqrt(Pa) - 1/sqrt(Pb)) P` (100% base). Above it `V = ell (sqrt(Pb) - sqrt(Pa))` (100% quote). `V` is continuous at both edges (checked in `scripts/model-checks.ts`). Write `V(P) = ell * v`, with

```
v(P; Pa, Pb) = 2*sqrt(P) - P/sqrt(Pb) - sqrt(Pa)
```

`v > 0` for any non-empty range. It grows with `Pb` and shrinks with `Pa`, so a narrower range has a smaller `v`: one dollar buys more liquidity.

**Full-range sanity check.** Let `Pa -> 0` and `Pb -> infinity`. Then `v -> 2*sqrt(P)` and

```
LVR / V = (sigma^2 * ell * sqrt(P) / 4) / (2 * ell * sqrt(P)) = sigma^2 / 8
```

This is the constant-product result in the LVR paper: a full-range pool loses `sigma^2/8` of its value per year to LVR. A concentrated range divides the same LVR by a smaller `V`, so its LVR drag is larger by the factor `2*sqrt(P) / v(P; Pa, Pb)`.

## 4. Position size and range width

The board's headline yield for a position needs two inputs that earlier versions of this model left out: how large the position is relative to the pool, and what the range does to that. This section derives both and states exactly when range width can change the sign of net yield.

### 4.1 Fee and LVR per unit of the position's own liquidity

A deposit of `D` dollars in the range `[Pa, Pb]` buys

```
ell = Dq / v = (D / quote USD price) / v(P; Pa, Pb)
```

units of liquidity. It joins a pool whose fee-side liquidity is `L_eff`, so it earns the share `ell / (L_eff + ell)` of the in-range fees (the pool's volume is held fixed). Per unit of the position's own liquidity, per year:

```
fee per unit ell   F(ell) = f * Vq / (L_eff + ell)
LVR per unit ell   R      = sigma^2 * sqrt(P) / 4                     (does not depend on ell)
```

Dividing by `v` turns both into rates on position value:

```
fee APR   = F(ell) / v = f * Vq / ((L_eff + ell) * v)
LVR drag  = R / v      = sigma^2 * sqrt(P) / (4 * v)
net yield = (F(ell) - R) / v
          = [ f * Vq / (L_eff + ell)  -  sigma^2 * sqrt(P) / 4 ] / v
```

`ell -> 0` is an **infinitesimal position**: `F = f * Vq / L_eff`, which is the older formula. The app reports `dilution = L_eff / (L_eff + ell)` (fee APR at this size divided by fee APR of an infinitesimal position) and `feeShare = ell / (L_eff + ell)`.

LVR per unit liquidity does not change with size because LVR is linear in the liquidity held, so a larger deposit loses proportionally more to arbitrageurs. Only the fee share changes, because the pool's fees are divided among more liquidity.

### 4.2 Range width, infinitesimal position

For `ell -> 0`:

```
fee APR / LVR drag = (f * Vq / L_eff) / (sigma^2 * sqrt(P) / 4) = 4 * f * Vq / (sigma^2 * L_eff * sqrt(P))
```

This contains no `Pa` and no `Pb`. `v` cancels, so the sign of net yield is the sign of `f * Vq / L_eff - sigma^2 * sqrt(P) / 4`, which does not depend on the range. Range width only scales the **size** of the net yield through `1 / v`: a narrower range makes a negative number more negative and a positive number more positive. Breakeven sigma and breakeven volume are also range-independent in this limit.

### 4.3 Range width, finite position

At a finite deposit `ell = Dq / v` depends on the range, and `v` shrinks as the range narrows, so `ell` grows:

```
fee APR / LVR drag = 4 * f * Vq / (sigma^2 * sqrt(P) * (L_eff + Dq / v))
```

The ratio now depends on `v`. A narrower range needs more liquidity per dollar, the position is a larger share of the pool, and it dilutes its own fees more. So **range width can change the sign of net yield at a finite size**: a position that nets positive at a wide range can net negative at a narrow one. On a thin pool the effect is large, on a deep pool it is negligible.

Let `c_inf = 4 * f * Vq / (sigma^2 * L_eff * sqrt(P))` be the infinitesimal coverage. Then

```
fee APR / LVR drag = c_inf * L_eff / (L_eff + ell)  <=  c_inf
net yield > 0  <=>  ell < L_eff * (c_inf - 1)
```

Three consequences:

1. If `c_inf <= 1` the pool is net negative at every size and every width. Narrowing or widening the range cannot rescue it.
2. If `c_inf > 1` there is a liquidity headroom `L_eff * (c_inf - 1)`. A position larger than the headroom nets negative. Because `ell = Dq / v`, a narrower range reaches the headroom at a smaller dollar deposit.
3. Dilution only ever lowers the fee side, so a size or width change can turn a positive result negative but never a negative one positive.

The planner on the pool page prints fee APR / LVR drag, net yield and dilution at three symmetric widths (2%, 10% and 25% half-width) for the chosen deposit, so the effect is visible for the current pool and size (`sizeAwareStatement` in `src/lib/sizing.ts`).

### 4.4 Where size is applied

| Output | Size handling |
|---|---|
| Board (`/?size=`) | Default deposit 5,000 USD; selector 1K, 5K, 10K, 50K. Columns Fee APR, Dilution, Net yield, Breakeven volume and Volume coverage are at the selected size. LVR drag is size-independent. |
| Pool page | A deposit box (default 5,000 USD, any value from 1 to 10,000,000) sets the size of the headline fee APR and net yield. The infinitesimal-position net yield, break-even sigma, break-even volume and coverage are shown next to them. A table gives net yield, fee share and dilution at 1K, 5K, 10K and 50K. |
| Flag | A deposit above 10% of the pool's TVL gets a visible flag ("fees diluted"). |
| `/api/plan` | Accepts `depositUsd` (1 to 10,000,000). Liquidity is fixed at the entry price and kept across price shocks, so dilution is the same in every scenario. |
| Regime table, sibling table, My positions model | Infinitesimal position. They do not apply the deposit. |

Assumptions: the pool's volume does not change when the deposit arrives, and the new liquidity sits on the ticks that traded (the traded ticks lie inside the range). Both are simplifications.

`tests/sizing.test.ts` checks the formulas by hand, that size to zero reproduces the infinitesimal result, monotonicity in size, and that the ratio is range-invariant for an infinitesimal position and not at finite size. `tests/robust.test.ts` and `scripts/model-checks.ts` assert the infinitesimal invariance (to 10 decimals in the unit test, 1e-9 in the script) at half-widths from 2% to 99%.

## 5. Fee model: effective liquidity, base and effective fee, fee check

### 5.1 Fee income per unit liquidity and effective liquidity `L_eff`

A swap that moves the price through an interval where the pool has liquidity `L(s)` (with `s = sqrt(P)`) trades quote volume `dy = L(s) ds` and pays fees `f * dy` to the liquidity in force. A position with liquidity `ell` at that tick receives the share `ell / L(s)` (for an infinitesimal position). So a unit of position liquidity earns `f * dq / L` from a trade of quote volume `dq` at liquidity `L`.

**One-tick version.** If the 24h volume had all been traded at the liquidity `L_now` of the current tick, the fee per unit liquidity per year would be `f * Vq / L_now`. This is a poor approximation: the account's `liquidity` field is the liquidity of one tick. It jumps whenever the price crosses an initialized tick, so a fee APR computed from it can change between two reads while nothing about trading has changed.

**Effective liquidity.** The fee side therefore uses `L_eff`, reconstructed from the Whirlpool tick arrays (`src/lib/liquidity.ts`, `src/lib/tickProfile.ts`).

1. *Rebuild the profile.* One `getMultipleAccounts` call reads the pool account, its Oracle account (empty for static pools) and the tick arrays around the last 7 days of traded prices (at most 40 arrays), all at the same slot. The initialized ticks carry `liquidityNet`. Anchoring on the account's own `L_now` at the current tick and walking outward, `L(k) = L_now + sum of net(t)` for the ticks `t` between the current tick and `k` (with a sign flip below the current tick). Outside the fetched window `L` is held at the edge value. Two self-checks must pass or the result is "insufficient": the rebuilt profile reproduces `L_now` at the current tick, and `L` is never negative.
2. *Per candle.* For each 5-minute candle the ticks spanned are `floor(tick(low))` to `floor(tick(high))`. `L_h,c` is the harmonic mean of `L(k)` over those ticks. Ticks with no liquidity are excluded: no fees can be earned there.
3. *Combine.* Over the last 24 hours, candles are combined with their quote volume `q_c` as weight:

```
L_h,c = N_c / sum_{k in span_c, L(k) > 0} 1 / L(k)                    (N_c = number of ticks with L > 0)
L_eff = sum_c q_c / sum_c ( q_c / L_h,c )                             (volume-weighted harmonic combination)
```

`L_eff` is the single liquidity that would give the same fee per unit liquidity as the profile does.

**Why harmonic.** A swap that moves the price through tick `k` pays `f * dq` of fees to the liquidity `L(k)` in force. A unit of position liquidity at that tick takes the share `1 / L(k)`, so it earns `f * dq / L(k)`. If a candle's volume `q_c` is spread evenly over the `N_c` ticks it spans, the candle's fee per unit liquidity is `f * q_c * mean(1/L)`, and `mean(1/L)` is exactly `1 / L_h,c`. A harmonic mean weights thin zones more, which is right because fee per unit liquidity is largest where liquidity is thin. A tick is a constant step in `ln P`, so "evenly over the ticks" means evenly in log price.

**When it is reported as insufficient.** Fewer than 6 five-minute candles with volume in the last 24 hours, or less than 90% of that volume sitting on candles whose span has a defined `L_h,c`, or a failed self-check or an undecodable tick array. The app then says "insufficient liquidity data" and shows no `L_eff`.

**What the app shows.** `L_eff` and the single-tick `L_now` next to each other. A flag appears when `|L_eff / L_now - 1|` exceeds 25%. A candle's low-to-high span, not its path, defines the ticks, so a candle that moved up and down inside a narrow band counts only that band. The headline fee APR does not use `L_now`. The regime rows and the sibling table fall back to `L_now` when their own data is too thin, and mark those cells with a dagger.

The liquidity distribution of the last 24 hours is assumed equal to today's, because historical tick arrays are not available from the current account state. Liquidity providers that entered or left during the day are not seen.

### 5.2 Base fee and effective fee

The `feeRate` field of the Whirlpool account (byte 45, units of 1e-6 of the trade size) is the fee for a **static-fee** pool. For an **adaptive-fee** pool it is only the base component: the fee charged is the base fee plus an adaptive component that rises with recent price volatility, so it is highest in the swaps that move the price and cause LVR.

**Detection.** The account stores `fee_tier_index_seed` (u16 at byte 43) and `tick_spacing` (u16 at byte 41). A static pool has `fee_tier_index_seed == tick_spacing`. An adaptive pool has `fee_tier_index_seed != tick_spacing`. (For the adaptive tiers that exist on Orca's main config the index is a sequence number from 1025 to 1036, not a function of the tick spacing; see section 13.) Of the 15 curated pools, the 7 tokenized-stock pools are adaptive-fee pools and the 8 SPL pairs are static. This was read from the chain; it is not assumed from the category.

**Current adaptive component (MEASURED, instantaneous).** An adaptive pool has an Oracle account at the PDA with seeds `["oracle", whirlpool]`. It holds the constants and the volatility accumulator. Orca's formula for the adaptive part, in 1e-6 units of the trade size:

```
crossed       = volatility_accumulator * tick_group_size
adaptive_rate = ceil( control_factor * crossed^2 / (100_000 * 10_000^2) ),  capped at 100_000 (10%)
total_rate    = base_rate + adaptive_rate,                                   capped at 100_000
```

The app decodes the Oracle account with `@orca-so/whirlpools-client`, applies the program's reference-update rules (decay, reset, filter period) to the accumulator as a swap at the read time would see it, and shows the resulting adaptive component and total. This is a snapshot of a quantity that changes with every swap. It is **shown, not used** to compute `f_eff`.

**Effective fee `f_eff` used by the model.** For a static pool `f_eff = f_base`. For an adaptive pool, `f_eff = f_base * m`, where the multiplier `m` comes from the first available source:

| Order | Source | Condition | `m` | Status |
|---|---|---|---|---|
| 1 | On-chain fee growth | At least 6 hours of persisted `fee_growth_global` samples (section 5.3) | measured ÷ modeled fee per unit liquidity over the window, clamped to [1, 6] | Derived from a MEASURED fee-growth delta, but it also depends on `L_eff` |
| 2 | Orca public API | Source 1 unavailable | Orca's 24h `fees / volume` divided by `f_base`, clamped to [1, 6] | Third-party reported 24h average, not measured by this app |
| 3 | Base fee | Both unavailable | 1 | Lower bound: the app marks fee APR, net yield and coverage with `≥` and a dagger |

The pool page shows which source applied, the raw multiplier before the clamp, and a flag when the clamp was hit. When Orca's figure is available it is shown as a cross-check even if source 1 drives the model.

**The Orca public API is a non-CoinGecko dependency.** It is `GET https://api.orca.so/v2/solana/pools/{address}`, read for `stats["24h"].fees` and `.volume`. It is called only for adaptive-fee pools. Its figure sets `f_eff` only as the fallback in source 2, and the pool page shows it as a cross-check whenever it is available. Responses are cached for 10 minutes, a failure is cached for 60 seconds, the request times out after 5 seconds, and any failure is soft (the chain falls to source 3). Nothing else in the app depends on it.

**Labels in the app.** The base fee is MEASURED (`Base fee` on the board, pool page and sibling table). The effective fee appears in the MODEL ESTIMATE group, with its source named, and an adaptive marker next to the base fee.

### 5.3 Fee check: fee growth measured on-chain against the model

The Whirlpool account stores `fee_growth_global_a` (byte 165) and `fee_growth_global_b` (byte 245) as u128 Q64.64 numbers.

**Units.** On every swap the program adds `lp_fee_in_token / L_active` to the counter of the fee token, shifted left by 64 bits. `L_active` is the pool's raw liquidity at that moment, and `lp_fee_in_token` is the fee after the protocol share is taken. So `fg / 2^64` is the raw token units (the token's smallest unit) earned per one unit of raw liquidity, cumulative since pool creation, separately for token A and token B. A position in range for a whole interval with raw liquidity `l` earns `l * (fg_end - fg_start) / 2^64` raw units. With `L_real = L_raw / 10^((decA + decB) / 2)` and real token amounts `raw / 10^dec`:

```
fee_A_real per unit L_real = dfgA / 2^64 * 10^((decB - decA) / 2)
fee_B_real per unit L_real = dfgB / 2^64 * 10^((decA - decB) / 2)
```

Both are converted to quote units, the unit of the model's `L`, volume and fee per `L`. If Orca's token A is the base token (not flipped), `quote = fee_A * P + fee_B`; if flipped, `quote = fee_A + fee_B * P`. `P` is the mid price of each segment between two samples. The counters wrap modulo 2^128, so every delta is taken modulo 2^128.

**Samples.** The server stores a reading of every curated pool every 60 seconds (one `getMultipleAccounts` call for all pools) and on each core read, in JSON-lines files in `LVR_STATE_DIR` (default `~/.lvr-shield`). Retention is 8 days; samples older than 24 hours are thinned to one per 5 minutes. Samples survive restarts. A sample is `(time, slot, fee_growth_a, fee_growth_b, L, sqrtPrice)`.

**Window.** The window ends at the newest sample floored to a 5-minute boundary, and never later than the last 5-minute candle that is complete and published. It starts at the oldest sample or 24 hours before the end, whichever is later, rounded up to a 5-minute boundary. Both ends are candle boundaries, so no volume has to be pro-rated. The newest sample must be less than 30 minutes old.

**Measured against modeled over the same window:**

```
realized (MEASURED)    = sum over segments of the fee growth, in quote units per unit L
modeled  (MODEL)       = f_base * (1 - protocol share) * (quote volume of the window's 5m candles) / L_eff
ratio                  = realized / modeled
```

The modeled side uses the base fee, so the ratio is a fee multiplier plus whatever error `L_eff` carries.

| Window length | What the app does |
|---|---|
| Under 10 minutes | Nothing is computed: "window too short, N minutes so far". |
| 10 minutes to under 6 hours | The numbers and the ratio are shown, marked "window too short", informational only. They never drive `f_eff`. |
| 6 hours or more | The ratio is shown and, for an adaptive pool, becomes the multiplier `m` of section 5.2 (clamped to [1, 6]). |

**How to read the ratio.**

* **Static pool.** The fee is known, so the ratio isolates the liquidity reconstruction. A ratio near 1 means `L_eff` reproduces what the chain paid. It validates `L_eff`. A ratio away from 1 is an error in `L_eff` or in the volume window, not a fee effect.
* **Adaptive pool.** The ratio also contains the fee multiplier, so a ratio above 1 is consistent with an effective fee above the base fee. The two effects cannot be separated from this one number.

**It needs uptime.** The on-chain window starts accumulating when the server first samples. A fresh deployment has no 6-hour window for about 6 hours, and during that time adaptive pools use the Orca fallback (or the flagged base fee). The first board build also records the first sample. Samples persist across restarts in `LVR_STATE_DIR`, so a restart does not reset the window, but a deployment that deletes the directory does.

## 6. Net yield, breakeven sigma, breakeven volume, volume coverage

For a position in range (`Pa < P < Pb`), per year and per unit of position value, with `f` built from `f_eff` (section 5.2):

```
fee per unit liquidity     F = f * Vq / (L_eff + ell)        (ell = 0 for an infinitesimal position)
LVR per unit liquidity     R = sigma^2 * sqrt(P) / 4
fee APR                    = F / v
LVR drag                   = R / v
net yield                  = (F - R) / v            [MODEL ESTIMATE]
```

Out of range all three are 0.

**Breakeven sigma.** The volatility at which fees exactly pay for LVR, `F = R`:

```
sigma* = sqrt( 4 * F / sqrt(P) ) = sqrt( 4 * f * Vq / ((L_eff + ell) * sqrt(P)) )
```

**Breakeven volume.** The yearly quote volume at which `F = R` at the current `sigma`:

```
f * V* / (L_eff + ell) = sigma^2 * sqrt(P) / 4
V*                     = sigma^2 * (L_eff + ell) * sqrt(P) / (4 * f)
```

The board shows `V*` in USD per day: `V* / 365 x quote USD price`.

**Volume coverage.**

```
coverage = Vq / V* = fee APR / LVR drag = 4 * f * Vq / (sigma^2 * (L_eff + ell) * sqrt(P))
```

Coverage above 1x means the pool's fees cover its LVR at the current `sigma`. The 24h volume is a one-day sample, so coverage moves with the day's volume.

For an infinitesimal position (`ell = 0`) none of `sigma*`, `V*` or coverage depends on the range. At a finite size they do (section 4.3), because `ell` depends on `v`.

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

**Return-outlier sensitivity.** The estimator has no return filter: every return counts, and the headline sigma is never changed by a filter. Section 12 describes the flag that shows sigma with and without the largest 0.1% of returns, so a reader can see when a few extreme prints drive the number.

The estimator reduces the bias; it does not remove it. A 30-minute interval still carries `2*w^2/D` of noise variance, and thin pools with wide spreads keep a residual upward bias.

## 8. Out-of-range time: simulation and replay

Out-of-range time matters because the position earns nothing and takes no LVR there, and is fully in one asset. The app shows two independent estimates for the same horizon (default 7 days, 1 to 30 days accepted) and the same range, both expressed as a ratio to the entry price.

**Simulation (Monte Carlo).** Zero-drift geometric Brownian motion, constant `sigma` (the robust value), 15-minute steps (96 per day):

```
ln P_(t+dt) = ln P_t - sigma^2 * dt / 2 + sigma * sqrt(dt) * Z,    Z ~ N(0, 1)
```

The `-sigma^2*dt/2` term makes the price itself drift-free. A step counts as out of range if the price at the step end is at or beyond `Pa` or `Pb`. The generator is seeded (mulberry32), so the same inputs give the same output. The number of paths is 600 for horizons up to 10 days and fewer for longer ones (`paths = clamp(600000 / (96 * days), 200, 600)`, so that paths times steps stays bounded). The stress planner uses at most 400 paths. Because the price is observed only on a 15-minute grid, brief excursions between grid points are missed, so the simulation slightly understates time out of range.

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
| Off-hours + weekend | Weekday off-hours, weekend, and returns that cross the Friday or Sunday midnight boundary (not a market open or close) |
| Open/close transitions | The 30-minute returns that straddle 09:30 or 16:00 ET on a weekday |

### 9.1 Interval-based classification

The estimator works on 30-minute returns, and a return is an interval, not a point. A return belongs to a regime only when its **whole interval** lies in that regime. A return over `(a, b]` covers the span `[a, b)`, so it is classified by the regime at `a` and at `b - 1 s`:

* both in the same regime: that regime;
* one end in US market hours and the other not: **open/close transition**;
* otherwise (weekday off-hours on one side, weekend on the other): "mixed", counted in "Off-hours + weekend" and "All hours" only.

Examples in ET: 09:00 to 09:30 is wholly off-hours (the 09:30 print is still the pre-open close), 09:30 to 10:00 is wholly market hours, and 09:05 to 09:35 and 15:45 to 16:15 are transitions.

### 9.2 The transition bucket

A return that straddles the open or close is in neither "US market hours" nor "Off-hours". If it were dropped silently, the market-open repricing, usually the largest LVR event of a tokenized stock, would count nowhere and both rows would understate LVR. The app reports it:

* its own row, "Open/close transitions", for the window of 25 minutes before to 25 minutes after each weekday 09:30 and 16:00 boundary (the span a straddling 30-minute return can cover): sigma from the straddling returns only, volume, effective liquidity and fees from the 5-minute candles in that window. It is reported with its sample size and needs at least 20 straddling returns (about four opens or closes), otherwise it says so;
* "All hours", which includes the transitions;
* the **market-hours sigma with and without** the straddling returns, the net yield each gives, and the transition bucket's share of the variance and of the time. A straddling return also spans up to 25 minutes of off-hours, so the "with" figure is the upper side.

### 9.3 Per-regime estimate

For each regime the app uses only data from that regime:

* **sigma_R**: the robust estimator of section 7 on the returns classified into `R`.
* **Volume_R**: quote-token volume summed over the 5-minute candles that opened in the regime, divided by the calendar seconds of that regime in the window, then annualized.
* **L_eff,R**: the effective liquidity of section 5.1 over the candles of the regime (today's liquidity profile applied to the 7-day window). A regime with too little data uses `L_now` and is marked with a dagger.
* **Fee APR, LVR drag, net yield**: sections 5 and 6 with `sigma_R`, `Volume_R`, `L_eff,R`, the same range and the same `f_eff`, for an infinitesimal position.

`f_eff` is estimated over the trailing 24 hours at most, so every regime row uses the same fee. The adaptive fee is higher in volatile periods, so the off-hours rows can be overstated and the market-hours rows understated for adaptive-fee pools.

The window is the last 7 days, or the time since pool creation if shorter. A regime needs at least 6 hours of calendar time and enough returns, or the row shows "insufficient data" with the reason. All rows, including "All hours", use the 7-day average volume so that they are comparable; the headline board number uses the 24h volume instead. When the sign of the regime table disagrees with the headline, the pool page says so.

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

For a chosen range, horizon and optional deposit the planner reruns the yield model under named scenarios: baseline, `sigma` x2 and x3, price -10%, +10%, -25%, +25%, and a crash of -40% with `sigma` x3. In each scenario:

* The price is shocked, and `sigma` multiplied; the in-range test, composition and `v` are recomputed at the shocked price.
* The pool's active liquidity is held constant (no migration of other LPs), and the volume is unchanged.
* With a deposit, the position's liquidity `ell` is fixed at the entry price and kept across the shocks (a deposit does not change when the market moves), so the fee side is `f * Vq / (L_eff + ell)` in every scenario. Without a deposit the position is infinitesimal.
* "Value vs entry holdings" is `V(shocked P)` divided by the value of the entry token amounts held at the shocked price, minus 1.
* Out-of-range time is the Monte Carlo of section 8 from the shocked price, at most 400 paths, fixed seed. It does not depend on the deposit.
* A shocked price outside the range is shown as "below-range" or "above-range": 100% of one token, 0 fees, 0 LVR.
* The size-aware statement (section 4.3) prints fee APR ÷ LVR drag at 2%, 10% and 25% half-widths for the current deposit.

Inputs are quantized before they reach a cache key: `lo` and `hi` to 4 significant digits, the horizon to whole days between 1 and 30. This bounds the number of distinct cached results and Monte Carlo runs a client can cause.

## 12. Data-quality guards

Each pool snapshot carries named flags computed from the data the snapshot was built from, with no extra CoinGecko or RPC call. A flag has a severity (`warn` or `bad`), a one-line reason with the numbers behind it, and the raw values. **A flag never changes or hides a number.** On the board, pools with at least one `bad` flag are ranked below all other pools when the table is sorted by net yield. The other sorts ignore data quality. The thresholds are this project's choices, defined in one place (`DQ` in `src/lib/dataQuality.ts`).

| Flag | Test | Warn | Bad |
|---|---|---|---|
| Stale candles | Age of the newest 5-minute candle's close | above 30 min | above 2 h (also: no candles at all) |
| Price gap | `abs(CoinGecko pool price / on-chain price - 1)` | above 50 bps | above 200 bps (warn if either price is unavailable) |
| Volume mismatch | `abs(sum of 5m candles over 24h in USD / CoinGecko volume_usd.h24 - 1)` | above 15% | above 40% (warn if the quote USD price is unavailable) |
| Turnover | `24h volume / TVL` | above 5x | above 10x (also: TVL zero or missing) |
| Low TVL | TVL | below 25,000 USD | none (warn only) |
| Sigma outliers | `sigma_full / sigma_trimmed - 1`, where the trimmed sigma drops the largest `abs(r)` returns, the top 0.1% (at least one) | above 15% | above 40% |
| Coverage | Share of the 288 five-minute intervals of the last 24 hours that have a candle (the interval window ends 2 minutes before now, the CoinGecko indexing lag) | below 90% | none (warn only) |

Notes on how to read them:

* **Stale candles** fires both when CoinGecko lags and when the pool did not trade; CoinGecko omits intervals without trades. The reason text says both.
* **Volume mismatch** compares two CoinGecko figures for the same 24 hours. A large gap means one of them is wrong or incomplete, and fee income is built from the 24h figure.
* **Turnover** above the thresholds suggests a thin pool, a few large trades or wash trading.
* **Sigma outliers** removes the largest returns together with their elapsed time (gaps are not filled). The headline sigma stays the full-sample value. The flag exists so a reader can see that one bad print can lift sigma and LVR.
* The data-quality summary is also in `/api/health`. Data quality is information there: it never makes the health check fail.

## 13. Same-pair sibling discovery

The fee-tier comparison on the pool page lists other Orca Whirlpools for the same token pair, run through the same model at the same default range. Discovery does not depend on a CoinGecko listing.

1. **Derive.** An Orca Whirlpool address is a program-derived address with seeds `["whirlpool", whirlpoolsConfig, tokenMintA, tokenMintB, feeTierIndex (u16, little endian)]` under the Whirlpool program, where `tokenMintA` and `tokenMintB` are in the order stored in the pool account. The app derives the address for every fee-tier index on Orca's main config: 22 indices, 10 static tiers (1, 2, 4, 8, 16, 64, 96, 128, 256 and 32896, the full-range tier) and 12 adaptive tiers (1025 to 1036). For an adaptive tier the index is a sequence number and the tick spacing is a field of the tier account, so the index is not `1024 + tick spacing` in general. `scripts/scan-fee-tiers.ts` re-reads the tier accounts from the chain and prints what exists.
2. **Read and validate.** One `getMultipleAccounts` call reads the curated pool and every derived address. Before any sibling is trusted, the curated pool's own account must re-derive to its own address under the same config and mints. Each candidate account is then checked: owner is the Whirlpool program, the Anchor discriminator and size match, the config is Orca's main config, the two mints are the pair, and the account's own `fee_tier_index_seed` equals the index it was derived from. A candidate that does not exist is an unused tier. A candidate that exists but fails a check is listed as skipped with the reason.
3. **Price.** TVL and 24h volume for the siblings come from one CoinGecko `pools/multi` call (cached for 10 minutes, at most 30 addresses). A pool is "indexed" only when TVL and 24h volume are real numbers. A sibling CoinGecko does not index is listed as **on-chain only**: its fee tier, price and active liquidity are shown, and it gets no volume, no TVL, no sigma and no yield. Nothing is invented for it.
4. **Model.** For an indexed sibling with trades, the app fetches its 5-minute candles and builds `L_eff` and sigma as for a curated pool. A sibling whose own candles give too few returns borrows the curated pool's sigma and is marked. A sibling with too little tick data falls back to `L_now` and is marked. An adaptive sibling has no stored fee-growth history here, so its effective fee comes from the Orca public API, else the base fee flagged as a lower bound.
5. **Cap and flags.** At most 5 siblings are shown, ranked by 24h volume with CoinGecko-indexed pools first, then on-chain-only pools by active liquidity. On-chain-only pools with zero active liquidity are dropped with a reason. A sibling with 24h volume under 10,000 USD is marked "thin: unreliable", because fee APR scales with a tiny volume sample.

## 14. My positions

For a connected wallet, `GET /api/positions` lists the wallet's Orca Whirlpool positions (Orca SDK `fetchPositionsForOwner`), read-only. At most 25 are shown (positions with liquidity first, largest first), cached 30 seconds per owner.

| Field | Source and rule |
|---|---|
| Range, in or out of range | Position ticks against the pool's current tick. A position is active while `tickLower <= tick < tickUpper` (Orca's rule). |
| Token amounts | Orca SDK `decreaseLiquidityQuote` at the pool's current price, no slippage. |
| Uncollected fees | The position's recorded `fee_owed` plus fees accrued since its last update (Orca SDK `collectFeesQuote` with the pool and tick accounts). Liquidity-mining rewards and Token-2022 transfer fees are not included. |
| USD values | Quote-token USD price from the same CoinGecko-backed snapshot as the board. Only for curated pools. |
| Model net yield | The board's `sigma`, `L_eff`, `f_eff` and volume applied to the position's own range, per unit of position value, while in range. **Curated pools only.** The position's own dilution is not applied (infinitesimal-position figure). Other pools show "not modeled". |
| What-if | The position's value at price moves of -25%, -10%, +10% and +25%, same liquidity and range, from the formulas of section 3, against the amounts held now. |

The what-if is a stress table. **The entry cost basis is not on-chain, so the app cannot compute gain or loss since the position was opened, and it does not show one.**

"Stage close" builds the Orca SDK's close-position transaction server-side, simulates it, and runs through the same guard as the planner (README, "How Solana is used"). Positions held in a position bundle are listed but cannot be staged: closing them needs a different instruction that the app does not build.

## 15. Data sources per input

| Input | Source | Exact endpoint or read |
|---|---|---|
| Pool TVL | CoinGecko | `GET /onchain/networks/solana/pools/multi/{addresses}` (board) and `/pools/{address}` (pool page), `reserve_in_usd` |
| 24h volume (USD) | CoinGecko | same, `volume_usd.h24` |
| Quote token USD price | CoinGecko | same, `quote_token_price_usd` |
| CoinGecko pool price | CoinGecko | same, `base_token_price_quote_token` |
| Pool creation time | CoinGecko | same, `pool_created_at` |
| Token to CoinGecko coin id (setup) | CoinGecko | same with `include=base_token,quote_token`, `coingecko_coin_id` |
| 5-minute candles, 7 days (`sigma`, regimes, divergence, volume by regime, fee check) | CoinGecko | `GET /onchain/networks/solana/pools/{address}/ohlcv/minute?aggregate=5&currency=token&include_empty_intervals=false&limit=1000&before_timestamp=...`. After the first full fetch only the newest candles are requested; the history is rebuilt in full every 6 hours. |
| 1-hour candles, 90 days (replay) | CoinGecko | `GET /onchain/networks/solana/pools/{address}/ohlcv/hour?aggregate=1&currency=token&...` (pool page only) |
| Sibling pools: TVL and 24h volume | CoinGecko | `GET /onchain/networks/solana/pools/multi/{addresses}` (one call, 10 minute cache) |
| Reference price, tokenized stock | CoinGecko | `GET /rwas/{id}/tickers` (volume-weighted over non-stale, non-anomalous venues) |
| Reference series, tokenized stock | CoinGecko | `GET /rwas/{id}/market_chart?days=1` or `7` (`tokenized_prices`) |
| Reference series, SPL tokens | CoinGecko | `GET /coins/{id}/market_chart?vs_currency=usd&days=1` or `7` |
| Reference spot, quote and base USD | CoinGecko | `GET /simple/price?ids=...&vs_currencies=usd` |
| Top holders of a token (demo-wallet search hints only) | CoinGecko | `GET /onchain/networks/solana/tokens/{mint}/top_holders?holders=10` |
| Price, active tick, tick spacing, fee tier index seed, active `L`, base fee, protocol fee rate, `fee_growth_global_a/b` | Solana RPC | Whirlpool account, decoded in `orca.ts`; the owner is checked against the Whirlpool program |
| Adaptive-fee Oracle (volatility accumulator, constants) | Solana RPC | Oracle PDA `["oracle", whirlpool]`, in the same `getMultipleAccounts` call as the pool |
| Tick arrays (liquidity profile for `L_eff`) | Solana RPC | `getMultipleAccounts` on the pool account, its Oracle and its tick arrays, same slot |
| Sibling pool accounts | Solana RPC | `getMultipleAccounts` on the derived PDAs (section 13) |
| Wallet positions, tick data for pending fees | Solana RPC | Orca SDK reads through the server RPC |
| Orca 24h fees and volume (adaptive-fee fallback and cross-check) | Orca public API | `GET https://api.orca.so/v2/solana/pools/{address}`. Not CoinGecko. |

CoinGecko reference series granularity, as observed in the responses: the RWA and coin charts return about 5-minute points for 1 day and hourly points for 7 days. The 7-day series is used for the sigma cross-check; the 1-day series for 24h divergence.

For a pool whose quote token is not USDC, the reference price of the base in quote terms is `ref_usd(base) / ref_usd(quote)`, with the quote series sampled at the nearest timestamp within 10 minutes. For USDC-quoted pools the base USD series is used directly.

The curated pool set (`data/pools.json`) was verified once, on 2026-12-10, against CoinGecko and chain data (`scripts/verify-pools.ts`). The app does not re-verify the set at runtime.

## 16. Units and conventions

* **Price orientation.** `P` is quote per base, in CoinGecko's orientation. Orca fixes token A and token B by mint order. When Orca's token A is CoinGecko's quote token (the pool is "flipped"), the app inverts the Orca price: `P = 1 / p_orca`, and converts the range to ticks in Orca's orientation.
* **Price from the account.** `p_orca = (sqrtPriceX64 / 2^64)^2 * 10^(decA - decB)`; tick price `1.0001^tick * 10^(decA - decB)`.
* **Real liquidity.** `L_real = L_raw / 10^((decA + decB) / 2)`, so that `y = L_real * sqrt(P)` is in quote-token units.
* **Volume in quote units.** The OHLCV is requested with `currency=token`, so prices are quote per base and the volume `v` is in quote-token units. The sum of 24 hourly volumes was checked against `volume_usd.h24` on one pool, and the data-quality guard of section 12 checks the 5-minute sum against it for every pool.
* **Annualization.** `sigma` uses a 365.25-day year. Volume converted from a day to a year uses 365 in the board and the pool page; the regime table uses the 365.25-day year. The difference is 0.07%. The fee-check annualization uses 365 days.
* **Fee rate.** `feeRate` is in units of 1e-6 (400 means 0.04%); `protocolFeeRate` is the share of the fee in basis points. An adaptive fee is in the same 1e-6 units, capped at 100,000 (10%).
* **Fee growth.** `fee_growth_global` is Q64.64 per unit of raw liquidity, net of the protocol share (section 5.3).
* **Ticks.** Positions are snapped outward to the pool's tick spacing, so the displayed range half-width differs slightly from the requested one. A tick array holds 88 ticks.

## 17. Limitations

1. **Zero-drift GBM and constant sigma.** Real prices trend, jump and cluster. A trending market makes in-range time shorter and LVR heavier than the model says.
2. **L_eff is a reconstruction.** It assumes the liquidity distribution of the last 24 hours equals today's, and that each candle's volume is spread evenly over the ticks between its low and high. Neither is observed. Only the pool's current tick arrays are available, so liquidity that was added or removed during the day is invisible.
3. **One day of volume.** Fee income uses the 24h volume. One unusual day moves the result and the coverage ratio.
4. **Microstructure noise remains** after subsampling (section 7), more so in thin pools.
5. **LVR is not total risk.** It measures adverse selection against arbitrageurs. It excludes impermanent loss in inventory terms (the position's value change versus holding), token price risk, smart-contract risk, MEV and gas. The "value vs entry holdings" column in the planner is the inventory view.
6. **Position size.** The size-aware figures assume the pool's volume does not change when the deposit arrives and that the new liquidity sits on the ticks that traded. The regime table, the sibling table and the My positions model are infinitesimal-position figures. They ignore the position's own dilution.
7. **Effective fee fallback is a 24-hour average applied to every regime.** When the fee comes from the Orca API, or from an on-chain window that is not specific to a regime, the same `f_eff` is used in every regime row. Adaptive fees are higher in volatile periods, so off-hours rows can be overstated and market-hours rows understated.
8. **The on-chain fee window needs uptime.** Driving `f_eff` from fee growth needs at least 6 hours of samples. A new deployment starts without them and uses the Orca fallback (or the flagged base fee) until they accumulate. Windows shorter than 6 hours are shown for information only.
9. **The chain measurement absorbs any `L_eff` error.** The measured ÷ modeled ratio is a fee multiplier only if `L_eff` is right. On an adaptive pool a multiplier derived from it also carries the `L_eff` error, which then cancels in fee APR to the extent that the window resembles the last 24 hours. The clamp [1, 6] bounds the effect. On a static pool a ratio away from 1 is read as an `L_eff` or volume-window error.
10. **Fee-check windows are noisy.** Volume and fees are lumpy, especially on thin pools. The check compares the window's volume with the 24-hour `L_eff`, which may not describe that window.
11. **Orca public API.** The fallback fee is third-party data, a 24-hour average, and it can be unavailable. The base fee then stands in, flagged as a lower bound.
12. **Sibling pools.** Thin siblings are flagged unreliable. A sibling may borrow the curated pool's sigma or fall back to `L_now`; both are marked. A sibling that CoinGecko does not index has no volume and no yield. At most 5 siblings are shown.
13. **Reference price for tokenized stocks** is an aggregate over issuers and venues, not an exchange feed. Holidays and early closes are not modeled.
14. **Regime classification** uses 30-minute intervals. A return that crosses an open or close appears in the transition bucket and is excluded from the market-hours and off-hours rows. The transition row has few samples (about 5 straddling returns per boundary on the 5-minute grid) and is reported with its count.
15. **Data-quality flags are heuristics.** The thresholds are project choices, not statistical tests. A flag shows where to look. It does not prove an input is wrong, and a clean pool is not proven right.
16. **Stage, simulation and positions are not yield.** The transaction simulation uses live chain state and does not forecast any return. My positions shows no gain or loss since entry (the cost basis is not on-chain), and its fees exclude rewards and Token-2022 transfer fees.
17. **Curation and survivorship.** Only pools in `data/pools.json` are served. All 23 verified candidates passed the checks in `scripts/verify-pools.ts` (coverage of 5-minute candles of at least 50%, no bad tick above a 25% log return, at least 200 reference points, median absolute divergence under 400 bps, TVL of at least 5,000 USD and 24h volume of at least 20,000 USD). The served 15 were then picked by hand: a balanced mix of 8 SPL pairs and 7 tokenized stocks, and a cap set by the CoinGecko credit budget. The other 8 are listed under `selection` in `data/verification-report.json` with the note that no pool-specific defect was recorded for them. The candidate list is hand-collected, not an exhaustive scan of Orca, and the pools were active on 2026-12-10. Pools that died or were drained earlier were never candidates, so the board describes pools that survived to that date and says nothing about pools that failed.
18. **One server instance.** The caches, the rate limiter and the board state live in process memory, so run one instance. Two instances would also write the same sample files.

## 18. How the model is checked

* `tests/lvr.test.ts`: the formula, out-of-range composition, regime boundaries across daylight saving, Whirlpool account decoding.
* `tests/robust.test.ts`: the estimator against a series with known `sigma` and added noise (the 5-minute estimate is biased upward, the robust one is close), gap handling, insufficient-data states, range-width invariance of the infinitesimal position, replay against Monte Carlo on synthetic data, regime table.
* `tests/sizing.test.ts`: size-aware formulas computed by hand, size to zero equals the infinitesimal result, monotonicity, range-width behavior at finite size, the size table and the planner statement.
* `tests/adaptive-fee.test.ts`, `tests/fee-growth.test.ts`: adaptive detection from real account bytes, the Oracle fee formula, the effective-fee fallback chain and clamp, fee-growth wraparound and unit conversion, the fee-check window rules.
* `tests/data-quality.test.ts`, `tests/health-dq.test.ts`: each flag at and around its threshold, the outlier trim, and the rule that bad-flag rows rank last and are never hidden.
* `tests/siblings.test.ts`, `tests/siblings-compare.test.ts`: PDA derivation against real account bytes, candidate validation, ranking and CoinGecko pricing, candle orientation.
* `tests/regime-transition.test.ts`: interval classification and the transition bucket.
* `tests/positions-*.test.ts`: state classification, orientation, what-if values against the Orca SDK amounts, response shape and cache, rate-limit wiring and secret scrubbing.
* `tests/state-store.test.ts`, `tests/sampler.test.ts`, `tests/background-health.test.ts`, `tests/board-swr.test.ts`, `tests/candles5m.test.ts`: persistence and retention, the sampler, background loops, `/api/health`, stale-while-revalidate and incremental candles.
* `npm run test:model-checks` (`scripts/model-checks.ts`): the model checks plus live read-only checks on SOL/USDC (on-chain price against CoinGecko, `sigma` estimates, replay and simulation, divergence). Needs `.env.local`.
* `scripts/check-adaptive.ts` compares the Oracle-derived adaptive fee with Orca's public API for every adaptive curated pool. `scripts/positions-check.ts` runs My positions and a close simulation against a real public wallet, read-only.
