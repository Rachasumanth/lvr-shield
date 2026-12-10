"use client";
import { useState } from "react";
import type { Snapshot } from "@/lib/board";
import type { StagedTx } from "@/lib/stage";

export default function StagePanel({ snap, lo, hi }: { snap: Snapshot; lo: string; hi: string }) {
  const [owner, setOwner] = useState("");
  const [token, setToken] = useState<"base" | "quote">("quote");
  const [amount, setAmount] = useState("100");
  const [mint, setMint] = useState("");
  const [out, setOut] = useState<StagedTx | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const post = async (body: unknown) => {
    setBusy(true);
    setErr(null);
    setOut(null);
    try {
      const r = await fetch("/api/stage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? r.statusText);
      setOut(j);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card" style={{ marginTop: 16 }}>
      <h3>Transaction staging (build only, never sent)</h3>
      <p className="muted small">Builds an unsigned Orca Whirlpool transaction for review. Nothing is signed with your key and nothing is submitted to mainnet. Paste any wallet address as the fee payer.</p>
      <div className="row">
        <label style={{ minWidth: 340 }}>
          Owner / fee payer address
          <input value={owner} onChange={(e) => setOwner(e.target.value.trim())} placeholder="Wallet public key" />
        </label>
        <label>
          Deposit token
          <select value={token} onChange={(e) => setToken(e.target.value as "base" | "quote")}>
            <option value="quote">{snap.quote.symbol}</option>
            <option value="base">{snap.base.symbol}</option>
          </select>
        </label>
        <label>
          Amount
          <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" style={{ width: 110 }} />
        </label>
        <button className="primary" disabled={busy || !owner} onClick={() => post({ action: "open", address: snap.address, owner, lo: Number(lo), hi: Number(hi), depositToken: token, amount: Number(amount) })}>
          Stage open position (range above)
        </button>
      </div>
      <div className="row" style={{ marginTop: 10 }}>
        <label style={{ minWidth: 340 }}>
          Existing position mint (protective exit)
          <input value={mint} onChange={(e) => setMint(e.target.value.trim())} placeholder="Position NFT mint" />
        </label>
        <button className="ghost" disabled={busy || !owner || !mint} onClick={() => post({ action: "close", owner, positionMint: mint })}>
          Stage close position
        </button>
      </div>
      {err && <div className="err">{err}</div>}
      {out && (
        <div style={{ marginTop: 12 }}>
          <div className="warn small">
            <b>NOT SENT.</b> {out.note}
          </div>
          <div className="kv small">
            <div>Kind</div>
            <div>{out.kind}</div>
            <div>Fee payer</div>
            <div>
              <code>{out.feePayer}</code>
            </div>
            {out.positionMint && (
              <>
                <div>Position mint</div>
                <div>
                  <code>{out.positionMint}</code>
                </div>
              </>
            )}
            <div>Instructions</div>
            <div>{out.instructionCount}</div>
            <div>Programs</div>
            <div>{out.programs.join(", ")}</div>
            <div>Still requires signature from</div>
            <div>{out.requiresSignatureFrom.join(", ")}</div>
          </div>
          <h4>Details</h4>
          <pre>{JSON.stringify(out.details, null, 2)}</pre>
          <h4>Unsigned transaction (base64)</h4>
          <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{out.base64Unsigned}</pre>
        </div>
      )}
    </section>
  );
}
