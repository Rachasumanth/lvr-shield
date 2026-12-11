# Demo script (about 2.5 minutes)

Every scene is reproducible on the deployed site: https://lvr-shield.100-49-174-38.sslip.io. Narration contains the two hook numbers only; yields change every minute, so read live values from the screen.

The video is a screen recording of the live site with a generated voice. A browser wallet extension cannot be scripted in a headless recording, so the wallet scene uses a test wallet that stands in for Phantom or Solflare. Its address is a real public wallet that holds Orca positions. It cannot sign, and nothing is sent.

| # | Scene | Start | Actions | Narration |
|---|---|---|---|---|
| 1 | Hook and who it is for | (same page) | Title card: SOL / USDC fee APR against net yield after LVR, at the default $5K deposit. | On Orca, SOL slash USDC shows liquidity providers a fee APR of 142 percent. After loss versus rebalancing, our model puts the net yield at minus 236 percent. LVR Shield is a risk board for Orca liquidity providers, built on CoinGecko data and live Solana state. |
| 2 | Board ranked by net yield | https://lvr-shield.100-49-174-38.sslip.io/ | Open the board. Wait for the table. The page zooms into the table. | The board ranks fifteen Orca pools by net yield at a deposit size you choose. Every column is labelled measured or model estimate. Pools with data quality problems are ranked last, never hidden. |
| 3 | Deposit size changes the ranking | (same page) | Pick $50K in the Position size selector and watch the ranking and the Dilution column. | Change the deposit to fifty thousand dollars and the ranking changes. A small pool cannot take a large deposit without diluting its own fees, so pools that look best for a thousand dollars drop down the list. |
| 4 | Measured on chain against modeled | (same page) | Set the size back to $5K, click the SOL / USDC link, and scroll to the 'Fee check: measured on-chain vs modeled' card. | To check the model against the chain, the pool page compares the fee growth recorded on chain with the fee our model predicts for the same window. On a static pool, a ratio near one means the liquidity reconstruction holds. Short windows are labelled as short. |
| 5 | Adaptive-fee pools (NVDAx) | (same page) | Click the logo, the Tokenized stocks tab, then NVDAx / USDC. Scroll to 'Projected net yield'. | Tokenized stock pools on Orca use adaptive fees. The fee stored in the pool account is only the base fee. The model uses the effective fee, and the page shows what the net yield would be with the base fee alone, so you can see how much the correction matters. |
| 6 | Audit drawer | (same page) | Open 'Formula & Inputs' and scroll to the volatility estimators. | Every input is auditable. The volatility estimator is named and cross-checked against the CoinGecko reference series, and the noisy five minute figure is shown only for transparency. |
| 7 | Same pair, other fee tiers | (same page) | Click the logo, the SPL pairs tab, the SOL / USDC link, and scroll to 'Same pair, other pools / fee tiers'. | The same pair is a different bet in a different fee tier. Siblings are found by deriving the Whirlpool addresses on chain, and pools CoinGecko does not index are shown without an invented volume. |
| 8 | Wallet connected: positions and a simulated close | (same page) | Click the logo. The page lists the connected wallet's Orca positions. Click 'Stage close' on the JUP / SOL position and wait for the simulation. | Connect a wallet and the app lists its Orca positions with state, fees and modeled yield. Stage close builds the real transaction and simulates it on mainnet with the wallet as fee payer. In this recording a test wallet that holds real positions stands in for a browser extension. It cannot sign, the send button is never clicked, and nothing is sent. |
| 9 | Close | (same page) | Click the logo to return to the board. | LVR Shield. The numbers are sourced, the model is auditable, and the risk is visible. Powered by CoinGecko. |

## What the scenes show

- The hook number comes from the live board at the default $5K deposit.
- The size selector changes the ranking: thin pools lose yield as the deposit grows.
- The fee-check card puts the fee growth the chain recorded next to the model's prediction for the same window.
- The adaptive-fee scene shows the base fee against the effective fee used by the model.
- The positions scene is a read-only listing plus a server-side simulation of closing a real position.
