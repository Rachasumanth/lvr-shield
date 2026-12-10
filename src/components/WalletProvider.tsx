"use client";
// Wallet Standard connection state for the whole app. Client-only: wallets are discovered in effects, never during render,
// so server HTML and the first client render are identical (no hydration mismatch).
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { connectWallet, disconnectWallet, INSTALL_LINKS, listSolanaWallets, onWalletChange, signAndSend as wsSignAndSend, subscribeWallets, supportsSignAndSend } from "@/lib/walletStandard";
import styles from "./wallet.module.css";

type Connected = { wallet: Wallet; account: WalletAccount; address: string };
type Ctx = {
  wallets: Wallet[];
  connected: Connected | null;
  connecting: boolean;
  error: string | null;
  canSignAndSend: boolean;
  openPicker: () => void;
  connect: (w: Wallet) => Promise<void>;
  disconnect: () => Promise<void>;
  /** Wallet-side sign and send. Only call from an explicit user click. Returns the base58 signature. */
  signAndSend: (tx: Uint8Array) => Promise<string>;
};

const WalletCtx = createContext<Ctx | null>(null);
const STORE_KEY = "lvr.wallet";

export function useWallet(): Ctx {
  const c = useContext(WalletCtx);
  if (!c) throw new Error("useWallet must be used inside <WalletProvider>");
  return c;
}

export default function WalletProvider({ children }: { children: ReactNode }) {
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [connected, setConnected] = useState<Connected | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const triedAuto = useRef(false);

  const adopt = useCallback((wallet: Wallet, accounts: readonly WalletAccount[]) => {
    const account = accounts.find((a) => a.chains.some((c) => c.startsWith("solana:"))) ?? accounts[0];
    if (!account) {
      setConnected(null);
      return;
    }
    setConnected({ wallet, account, address: account.address });
  }, []);

  // Discover wallets (they may register after page load).
  useEffect(() => {
    const refresh = () => setWallets(listSolanaWallets());
    refresh();
    return subscribeWallets(refresh);
  }, []);

  // Silent reconnect to the wallet used last time. Only returns an already-authorized account; never opens a prompt, never sends anything.
  useEffect(() => {
    if (triedAuto.current || !wallets.length) return;
    const saved = typeof localStorage !== "undefined" ? localStorage.getItem(STORE_KEY) : null;
    if (!saved) return;
    const w = wallets.find((x) => x.name === saved);
    if (!w) return;
    triedAuto.current = true;
    connectWallet(w, true)
      .then((accs) => (accs.length ? adopt(w, accs) : undefined))
      .catch(() => {});
  }, [wallets, adopt]);

  // Follow account switches / disconnects made inside the wallet.
  useEffect(() => {
    if (!connected) return;
    return onWalletChange(connected.wallet, (accs) => {
      if (!accs.length) setConnected(null);
      else adopt(connected.wallet, accs);
    });
  }, [connected?.wallet, adopt]); // eslint-disable-line react-hooks/exhaustive-deps

  const connect = useCallback(
    async (w: Wallet) => {
      setError(null);
      setConnecting(true);
      try {
        const accs = await connectWallet(w, false);
        adopt(w, accs);
        localStorage.setItem(STORE_KEY, w.name);
        setOpen(false);
      } catch (e) {
        setError((e as Error).message || "Connection was rejected");
      } finally {
        setConnecting(false);
      }
    },
    [adopt],
  );

  const disconnect = useCallback(async () => {
    const c = connected;
    setConnected(null);
    localStorage.removeItem(STORE_KEY);
    if (c) await disconnectWallet(c.wallet).catch(() => {});
  }, [connected]);

  const signAndSend = useCallback(
    async (tx: Uint8Array) => {
      if (!connected) throw new Error("Connect a wallet first");
      return wsSignAndSend(connected.wallet, connected.account, tx);
    },
    [connected],
  );

  const value = useMemo<Ctx>(
    () => ({ wallets, connected, connecting, error, canSignAndSend: !!connected && supportsSignAndSend(connected.wallet), openPicker: () => setOpen(true), connect, disconnect, signAndSend }),
    [wallets, connected, connecting, error, connect, disconnect, signAndSend],
  );

  return (
    <WalletCtx.Provider value={value}>
      {children}
      {open && <Picker wallets={wallets} connecting={connecting} error={error} onClose={() => setOpen(false)} onPick={connect} />}
    </WalletCtx.Provider>
  );
}

function Picker({ wallets, connecting, error, onClose, onPick }: { wallets: Wallet[]; connecting: boolean; error: string | null; onClose: () => void; onPick: (w: Wallet) => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  const missing = INSTALL_LINKS.filter((l) => !wallets.some((w) => w.name.toLowerCase().includes(l.name.toLowerCase())));
  return (
    <div className={styles.overlay} onClick={onClose} role="presentation">
      <div className={styles.modal} role="dialog" aria-modal="true" aria-label="Connect a wallet" onClick={(e) => e.stopPropagation()}>
        <div className={styles.modalHead}>
          <b>Connect a wallet</b>
          <button className="ghost" onClick={onClose} aria-label="Close">
            Close
          </button>
        </div>
        <p className="muted small" style={{ margin: "6px 0 10px" }}>
          Connecting only shares your public address. We never see keys and nothing is sent when you connect.
        </p>
        <ul className={styles.list} data-testid="wallet-list">
          {wallets.map((w) => (
            <li key={w.name}>
              <button className={styles.item} disabled={connecting} onClick={() => onPick(w)}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={w.icon} alt="" width={24} height={24} />
                <span>{w.name}</span>
                <span className={styles.tag}>Detected</span>
              </button>
            </li>
          ))}
          {missing.map((l) => (
            <li key={l.name}>
              <a className={styles.item} href={l.url} target="_blank" rel="noreferrer">
                <span className={styles.ph} aria-hidden />
                <span>{l.name}</span>
                <span className={styles.tagOff}>Not detected · Install</span>
              </a>
            </li>
          ))}
        </ul>
        {!wallets.length && <p className="small muted">No Solana wallet extension was detected in this browser. Install one above, then reload this page.</p>}
        {error && <div className="err small">{error}</div>}
      </div>
    </div>
  );
}
