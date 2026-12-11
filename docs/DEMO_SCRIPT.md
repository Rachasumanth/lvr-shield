# Demo script (under 3 minutes)

Every scene is reproducible by URL and clicks on the deployed site: https://lvr-shield.100-49-174-38.sslip.io

The video is rendered from the same scene list (`docs/demo-scenes.json`) with Playwright for the screen capture and a generated voice. Narration contains no live numbers on purpose: yields change every minute, so read them from the screen. About 399 words of narration in total.

| # | Scene | URL | Clicks | Narration |
|---|---|---|---|---|
| 1 | The problem and the badges | https://lvr-shield.100-49-174-38.sslip.io/ | Page loads on the board. Wait for the table. Scroll down slowly to the footer. | LVR Shield is a risk board for liquidity providers on Orca, on Solana. Headline fee APR hides loss versus rebalancing, the value arbitrageurs take whenever a pool lags the global price. Every number here is labelled. Measured columns come from CoinGecko and the chain. Model estimate columns are our calculations, and loss versus rebalancing is never shown as measured. |
| 2 | Ranked by net yield | (same page) | Click the SPL pairs tab, then scroll to the SOL / USDC row and hover it. | The board is ranked by net yield, which is fee APR minus modeled drag. Take the deepest pool, SOL slash USDC. Its fee APR looks large on paper, but the modeled drag is larger, so net yield is negative. Volume coverage shows how far daily volume sits from the break-even level. |
| 3 | Audit drawer for SOL / USDC | https://lvr-shield.100-49-174-38.sslip.io/pool/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE | Open the pool page, click 'Formula & Inputs', scroll through the drawer. | Open any pool for the audit trail. The Formula and Inputs drawer shows the price, tick bounds, active liquidity and the volatility estimator. Raw five minute returns are noisy, so we use a thirty minute subsampled estimate, and cross-check it against the CoinGecko reference series. A warning appears if the two differ by more than twenty five percent. |
| 4 | Effective liquidity | (same page) | Keep scrolling inside the drawer to the liquidity rows. | Active liquidity at one tick jumps between reads, which makes fee estimates unstable. So the fee side uses an effective liquidity rebuilt from the on-chain tick arrays. The page flags any pool where the two numbers differ by more than twenty five percent. |
| 5 | Tokenized stock regimes (NVDAx) | https://lvr-shield.100-49-174-38.sslip.io/pool/6R4r93V5fcMzc13CL2enEepDSYcr4Qx3ptZBDwudTXCo | Open NVDAx / USDC, scroll to 'Net yield by regime'. | Tokenized stocks behave differently when US markets are open. This table splits net yield between market hours and off hours plus weekend, using only timestamps and the CoinGecko multi venue reference price. It is not an exchange equity feed. Where the choice of volume window flips the sign, the page says so instead of picking one. |
| 6 | Same pair, other fee tiers (JUP / SOL) | https://lvr-shield.100-49-174-38.sslip.io/pool/C1MgLojNLWBKADvu9BHdtgzz1oZX4dZ5zGdGcgvvW8Wz | Open JUP / SOL, scroll to 'Same pair, other pools / fee tiers'. | The same pair is a different bet in a different fee tier. This table compares the other Orca pools for the pair, and marks thin pools as unreliable rather than ranking them. |
| 7 | Build and simulate the Orca transaction | https://lvr-shield.100-49-174-38.sslip.io/pool/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE | Open SOL / USDC, scroll to the staging panel, click 'Simulate as funded public wallet (demo)', wait for the result, scroll to decoded instructions and logs. | When you want to act, we build the real Orca open position transaction from your range. This simulation runs server side on mainnet, as a funded public wallet, read only. It succeeds, and shows the decoded instructions and the Orca program logs. With your own wallet, signing happens only in your wallet, only when you click, and only when your balances cover it. |
| 8 | Wallet connect | (same page) | Scroll to the top, click 'Connect wallet' to show the wallet list. | Phantom, Solflare and other Wallet Standard wallets connect here. Nothing is ever sent automatically, and we never hold keys. |
| 9 | Close | https://lvr-shield.100-49-174-38.sslip.io/ | Return to the board. | LVR Shield. The numbers are sourced, the model is transparent, and the risk is visible. Powered by CoinGecko. |

## Re-record

```bash
node ~/manager/video/make-video.mjs docs/demo-scenes.json demo.mp4
```

The wallet scene only opens the wallet list: the demo machine has no wallet extension and no funds, so no transaction is signed or sent in the video. The simulation scene runs as a funded public wallet and is labelled that way on screen.

## Checklist before publishing

- Board shows 15 pools, `errors` empty.
- Simulation scene shows `err: null` and Orca program logs.
- Upload the MP4 to YouTube, Loom or X and put the link in `docs/SUBMISSION.md` at `<DEMO_VIDEO_URL>`.
