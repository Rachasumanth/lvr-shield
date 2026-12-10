"use client";
import { shortAddr } from "@/lib/walletGuard";
import { useWallet } from "./WalletProvider";
import styles from "./wallet.module.css";

export default function WalletButton() {
  const { connected, connecting, openPicker, disconnect } = useWallet();
  if (!connected) {
    return (
      <button className="primary" onClick={openPicker} disabled={connecting} data-testid="connect-wallet">
        Connect wallet
      </button>
    );
  }
  return (
    <span className={styles.chip} data-testid="wallet-connected">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={connected.wallet.icon} alt="" width={18} height={18} />
      <span title={connected.address}>
        {connected.wallet.name} · <code>{shortAddr(connected.address)}</code>
      </span>
      <button className="ghost" onClick={() => void disconnect()}>
        Disconnect
      </button>
    </span>
  );
}
