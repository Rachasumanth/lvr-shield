# Demo script (2 minutes)

Live site: https://lvr-shield.100-49-174-38.sslip.io  ·  Repository: https://github.com/Rachasumanth/lvr-shield

The video is a screen recording of the live site with a generated voice and burned-in captions. Every number spoken is on screen. The board and pool-page numbers come from a snapshot of the live API taken on 2026-12-11 13:50 UTC, replayed to the page so that the narration and the screen agree; the fee check, positions list and close simulation come from the same live system. The snapshot label is shown on screen.

A browser wallet extension cannot be scripted in a headless recording, so the wallet scene uses a test wallet that stands in for Phantom or Solflare. Its address is a real public wallet that holds Orca positions. It cannot sign, the send button is never clicked, and nothing is sent.

| # | Scene | Actions | Narration |
|---|---|---|---|
| 1 | Hook: the number | Title card with the hook numbers (SOL / USDC, $5,000 deposit). | One pool on Orca advertises a one hundred twenty two percent fee A P R. After loss versus rebalancing, our model puts a five thousand dollar deposit at minus two hundred fifty three percent. |
| 2 | Problem: what headline APR leaves out | Open the board. It zooms into the table; the callout counts the pools with negative net yield. | Headline A P R counts the fees you earn. It does not count what arbitrageurs take back whenever the pool price lags the market. That cost is called L V R. On the day we measured, nine of fifteen pools were net negative at a five thousand dollar deposit. |
| 3 | Solution: ranking by deposit size | Highlight TSLAx / USDC at $5,000, then pick $50,000 in the Position size selector. | L V R Shield ranks each pool by what is left after that cost, for the deposit you choose. Move the deposit to fifty thousand dollars and the leaders fall. T S L A x goes from plus two hundred four percent to minus eighty four. A small pool cannot absorb a big deposit. |
| 4 | Adaptive-fee pools (NVDAx) | Select $5,000 again, open Tokenized stocks, then NVDAx / USDC. Zoom to 'Projected net yield'. | Stock pools charge an adaptive fee, and the pool account only shows the base fee. On N V D A x, the base fee alone gives minus seventy three percent for a very small position. With the fee the pool really charges, the same position earns plus nineteen. |
| 5 | Audit drawer | Open 'Formula & Inputs'. Zoom to the volatility estimators and highlight the robust estimate. | Every input is in the open: the volatility estimator, the liquidity, the fee, and the raw CoinGecko fields behind them. |
| 6 | Proof: measured on chain vs modeled | Open SPL pairs, then SOL / USDC. Zoom to the 'Fee check: measured on-chain vs modeled' card. | Is the model right? The chain records the fees it actually paid. Over the last two and a half hours, measured fees were within one percent of the model. The window is short, and the page says so. |
| 7 | Wallet connected: positions and a simulated close | Open the board with a test wallet connected; it lists the wallet's Orca positions. Click Stage close on the JUP / SOL position and wait for the simulation. | Connect a wallet and it lists your Orca positions. Stage close builds the real transaction and simulates it on mainnet. Here, a test wallet with real positions stands in for a browser extension. It cannot sign, and nothing is sent. |
| 8 | Public code | Open the GitHub repository page. | The code is public on GitHub, with the method written out so you can check it. |
| 9 | Close | Closing card with the live URL and the repository. | Try it now. Numbers you can audit, risk you can see. Powered by CoinGecko. |

Figures at the time of recording (model estimates at a $5,000 deposit unless stated): SOL / USDC fee APR 122%, net −253%; 9 of 15 pools net negative; TSLAx +204% at $5,000 and -84% at $50,000; NVDAx -73% on the base fee alone against +19% at the effective fee for a very small position; measured ÷ modeled fee 0.99× over 150 minutes (short window).

Re-recording: the scene file is `docs/demo-scenes.json`. Narration is spelled phonetically for the voice (for example "L V R"); captions use normal spelling.
