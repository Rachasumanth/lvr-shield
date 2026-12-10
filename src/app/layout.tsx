import type { Metadata } from "next";
import "./globals.css";
import WalletProvider from "@/components/WalletProvider";
import WalletButton from "@/components/WalletButton";

export const metadata: Metadata = {
  title: "LVR Shield",
  description: "Measured vs modeled LP risk for Orca Whirlpools on Solana, powered by CoinGecko.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <WalletProvider>
        <header className="top">
          <a href="/" className="brand">
            LVR Shield
          </a>
          <span className="muted">Orca Whirlpools · Solana</span>
          <a className="powered" href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer">
            Powered by CoinGecko
          </a>
          <span className="spacer" />
          <span className="badge measured">MEASURED</span>
          <span className="badge model">MODEL ESTIMATE</span>
          <WalletButton />
        </header>
        <main>{children}</main>
        <footer className="foot">
          <p>
            <b>MEASURED</b> = pool TVL, 24h volume, fee tier, pool prices, realized cross-venue divergence and CoinGecko reference prices. <b>MODEL ESTIMATE</b> = LVR drag, projected net yield and simulated out-of-range downtime. LVR is never a measured quantity.
          </p>
          <p>
            Reference prices are the CoinGecko Global Multi-Venue / Multi-Issuer Reference Price (aggregated across issuers and CEX/DEX venues). They are not a direct exchange equity quote. Not financial advice. Estimates are model outputs under stated assumptions; you are solely responsible for any decision or transaction. CoinGecko is the owner of the CoinGecko API and bears no liability for use of this app. This app collects no personal data and stores no wallet information; a connected wallet address is used only in your browser and in requests you trigger.
          </p>
          <p className="powered-foot">
            <a href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer">
              Powered by CoinGecko
            </a>{" "}
            · Price and market data from the CoinGecko API (Analyst plan).
          </p>
        </footer>
        </WalletProvider>
      </body>
    </html>
  );
}
