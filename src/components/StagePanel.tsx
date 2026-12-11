"use client";
import { useState } from "react";
import type { Snapshot } from "@/lib/board";
import { shortAddr } from "@/lib/walletGuard";
import { useWallet } from "./WalletProvider";
import { BalancesLine, SendGuardView, SimResultView, useStageFlow } from "./stageFlow";
import styles from "./wallet.module.css";

// The simulate / guard / send flow itself lives in stageFlow.tsx so MyPositions can reuse it for closing a listed position.
export { CloseFlow } from "./stageFlow";

export default function StagePanel({ snap, lo, hi }: { snap: Snapshot; lo: string; hi: string }) {
  const { connected, openPicker } = useWallet();
  const [previewAddr, setPreviewAddr] = useState("");
  const [token, setToken] = useState<"base" | "quote">("quote");
  const [amount, setAmount] = useState("100");
  const [mint, setMint] = useState("");
  const [action, setAction] = useState<"open" | "close">("open");

  const wallet = connected?.address ?? null;
  const owner = wallet ?? previewAddr;

  const flow = useStageFlow({
    wallet,
    owner,
    buildParams: (who) => (action === "open" ? { action: "open", address: snap.address, owner: who, lo: Number(lo), hi: Number(hi), depositToken: token, amount: Number(amount) } : { action: "close", owner: who, positionMint: mint }),
    balancesUrl: (who) => `/api/balances?owner=${encodeURIComponent(who)}&pool=${encodeURIComponent(snap.address)}`,
    resetKey: snap.address,
  });
  const { busy, err, simulate } = flow;

  const canSim = action === "open" ? Number(amount) > 0 && Number(hi) > Number(lo) : mint.length >= 32;

  return (
    <section className="card" style={{ marginTop: 16 }} data-testid="stage-panel">
      <h3>Open or close a position (simulate, then sign in your wallet)</h3>
      <p className="muted small">We never custody keys. Transactions are built and simulated server-side; signing and sending happen only in your wallet, only when you click, and only when the guard passes.</p>

      <div className="row" style={{ marginBottom: 10 }}>
        <div className={styles.seg} role="group" aria-label="Action">
          <button aria-pressed={action === "open"} onClick={() => setAction("open")}>
            Open position
          </button>
          <button aria-pressed={action === "close"} onClick={() => setAction("close")}>
            Close position (protective exit)
          </button>
        </div>
        {wallet ? (
          <span className="small">
            Owner and fee payer: your wallet <code title={wallet}>{shortAddr(wallet, 6)}</code>
          </span>
        ) : (
          <button className="primary" onClick={openPicker}>
            Connect wallet
          </button>
        )}
      </div>

      {!wallet && (
        <div className="row" style={{ marginBottom: 10 }}>
          <label style={{ minWidth: 340 }}>
            Preview as address (cannot be signed)
            <input value={previewAddr} onChange={(e) => setPreviewAddr(e.target.value.trim())} placeholder="Any wallet public key, for a read-only preview" />
          </label>
          <span className="muted small" style={{ maxWidth: 420 }}>
            Without a connected wallet you can still preview and simulate for any address. Signing needs a connected wallet.
          </span>
        </div>
      )}

      {action === "open" ? (
        <div className="row">
          <label>
            Deposit token
            <select value={token} onChange={(e) => setToken(e.target.value as "base" | "quote")}>
              <option value="quote">{snap.quote.symbol}</option>
              <option value="base">{snap.base.symbol}</option>
            </select>
          </label>
          <label>
            Amount ({token === "quote" ? snap.quote.symbol : snap.base.symbol})
            <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" style={{ width: 110 }} />
          </label>
          <span className="small muted">
            Range from the planner above: {lo || "?"} to {hi || "?"} {snap.quote.symbol} per {snap.base.symbol}
          </span>
        </div>
      ) : (
        <div className="row">
          <label style={{ minWidth: 340 }}>
            Position NFT mint
            <input value={mint} onChange={(e) => setMint(e.target.value.trim())} placeholder="Mint of the position you hold" />
          </label>
        </div>
      )}

      <div className="row" style={{ marginTop: 12 }}>
        <button className="primary" disabled={!!busy || !owner || !canSim} onClick={() => void simulate("wallet")} data-testid="simulate-wallet">
          {wallet ? "Simulate as my wallet" : "Simulate as this address"}
        </button>
        {action === "open" && (
          <button className="ghost" disabled={!!busy || !canSim} onClick={() => void simulate("demo")} data-testid="simulate-demo" title="Uses a real public wallet that holds enough SOL and both tokens. Read-only: nothing is signed or sent.">
            Simulate as funded public wallet (demo)
          </button>
        )}
        {busy && <span className="muted small">{busy}</span>}
      </div>
      {err && <div className="err small">{err}</div>}

      {wallet && <BalancesLine flow={flow} />}

      <SimResultView flow={flow} />

      <SendGuardView flow={flow} kindLabel={action === "open" ? "open position" : "close position"} poolName={snap.name} quoteSymbol={snap.quote.symbol} baseSymbol={snap.base.symbol} />
    </section>
  );
}
