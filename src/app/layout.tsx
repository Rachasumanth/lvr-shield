import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "LVR Shield",
  description: "Measured vs modeled LP risk for Orca Whirlpools. Read-only, no transactions sent.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="top">
          <a href="/" className="brand">
            LVR Shield
          </a>
          <span className="muted">Orca Whirlpools · CoinGecko Analyst · Solana RPC</span>
          <span className="spacer" />
          <span className="badge measured">MEASURED</span>
          <span className="badge model">MODEL ESTIMATE</span>
        </header>
        <main>{children}</main>
        <footer className="foot">
          <p>
            <b>MEASURED</b> = pool TVL, 24h volume, fee tier, pool prices, realized cross-venue divergence and CoinGecko reference prices. <b>MODEL ESTIMATE</b> = LVR drag, projected net yield and simulated out-of-range downtime. LVR is never a measured quantity.
          </p>
          <p>
            Reference prices are the CoinGecko Global Multi-Venue / Multi-Issuer Reference Price (aggregated across issuers and CEX/DEX venues). They are not a direct exchange equity quote. Read-only: this app stages transactions for review and never signs or sends them. Not financial advice.
          </p>
        </footer>
      </body>
    </html>
  );
}
