"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Snapshot } from "@/lib/board";
import type { StagedTx } from "@/lib/stage";
import type { SimulationResult } from "@/lib/simulate";
import { canSend, formatSol, formatUnitsUp, shortAddr, toGuardBalances, type Balances } from "@/lib/walletGuard";
import { base64ToBytes } from "@/lib/walletStandard";
import { useWallet } from "./WalletProvider";
import styles from "./wallet.module.css";

type SimResponse = {
  mode: "wallet" | "demo";
  simulatedAs: string;
  readOnly: true;
  tx: Omit<StagedTx, "base64Unsigned"> & { base64Unsigned: string | null };
  demoWallet: { address: string; lamports: string; baseRaw: string; quoteRaw: string } | null;
  simulation: SimulationResult;
};
type BalancesResponse = { owner: string; pool: string; lamports: string; tokens: { mint: string; symbol: string; decimals: number; raw: string; native: boolean }[] };
type Last = { res: SimResponse; paramsKey: string; at: number };

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  const j = await r.json().catch(() => ({ error: r.statusText }));
  if (!r.ok) throw new Error(j.error ?? r.statusText);
  return j as T;
}
const post = <T,>(url: string, body: unknown) => api<T>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export default function StagePanel({ snap, lo, hi }: { snap: Snapshot; lo: string; hi: string }) {
  const { connected, canSignAndSend, openPicker, signAndSend } = useWallet();
  const [previewAddr, setPreviewAddr] = useState("");
  const [token, setToken] = useState<"base" | "quote">("quote");
  const [amount, setAmount] = useState("100");
  const [mint, setMint] = useState("");
  const [action, setAction] = useState<"open" | "close">("open");
  const [last, setLast] = useState<Last | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [balances, setBalances] = useState<BalancesResponse | null>(null);
  const [balErr, setBalErr] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [sent, setSent] = useState<string | null>(null);

  const wallet = connected?.address ?? null;
  const owner = wallet ?? previewAddr;

  const paramsFor = useCallback(
    (who: string) => (action === "open" ? { action: "open", address: snap.address, owner: who, lo: Number(lo), hi: Number(hi), depositToken: token, amount: Number(amount) } : { action: "close", owner: who, positionMint: mint }),
    [action, snap.address, lo, hi, token, amount, mint],
  );
  const keyFor = (who: string, mode: string) => JSON.stringify([mode, paramsFor(who)]);
  const currentKey = keyFor(owner, "wallet");

  const loadBalances = useCallback(
    async (who: string) => {
      setBalErr(null);
      try {
        setBalances(await api<BalancesResponse>(`/api/balances?owner=${encodeURIComponent(who)}&pool=${encodeURIComponent(snap.address)}`));
      } catch (e) {
        setBalances(null);
        setBalErr((e as Error).message);
      }
    },
    [snap.address],
  );

  // Balances for the connected wallet (read-only; once per wallet/pool, and again after each simulation).
  const lastWallet = useRef<string | null>(null);
  useEffect(() => {
    const key = wallet ? `${wallet}:${snap.address}` : null;
    if (key === lastWallet.current) return;
    lastWallet.current = key;
    setBalances(null);
    setLast(null);
    setSent(null);
    setConfirming(false);
    if (wallet) void loadBalances(wallet);
  }, [wallet, snap.address, loadBalances]);

  const simulate = async (mode: "wallet" | "demo"): Promise<SimResponse | null> => {
    setBusy(mode === "demo" ? "Finding a funded public wallet and simulating… (first run can take a few seconds)" : "Building and simulating…");
    setErr(null);
    setSent(null);
    setConfirming(false);
    try {
      const body = mode === "demo" ? { ...paramsFor(""), mode, owner: undefined } : { ...paramsFor(owner), mode };
      const res = await post<SimResponse>("/api/stage/simulate", body);
      setLast({ res, paramsKey: keyFor(mode === "demo" ? "" : owner, mode), at: Date.now() });
      if (mode === "wallet" && wallet) void loadBalances(wallet);
      return res;
    } catch (e) {
      setErr((e as Error).message);
      return null;
    } finally {
      setBusy(null);
    }
  };

  const guard = useMemo(() => {
    const res = last?.res;
    const sim = res
      ? {
          ok: res.simulation.ok,
          mode: res.mode,
          owner: res.simulatedAs,
          message: res.simulation.err?.message ?? null,
          paramsKey: last.paramsKey,
        }
      : null;
    const balForGuard: Balances | null = balances ? toGuardBalances(balances) : null;
    return canSend({ walletAddress: wallet, signSupported: canSignAndSend, balances: balForGuard, requirements: res?.tx.requirements ?? null, simulation: sim, paramsKey: currentKey });
  }, [last, balances, wallet, canSignAndSend, currentKey]);

  const confirmAndSend = async () => {
    if (!wallet || !guard.ok) return;
    setBusy("Re-simulating with a fresh blockhash, then opening your wallet…");
    setErr(null);
    try {
      // The blockhash in the staged transaction expires after ~1 minute: rebuild and re-simulate right before signing.
      const fresh = await post<SimResponse>("/api/stage/simulate", { ...paramsFor(wallet), mode: "wallet" });
      setLast({ res: fresh, paramsKey: currentKey, at: Date.now() });
      if (!fresh.simulation.ok || !fresh.tx.base64Unsigned) {
        setConfirming(false);
        throw new Error(`Not sent. The fresh simulation failed: ${fresh.simulation.err?.message ?? "unknown error"}`);
      }
      const sig = await signAndSend(base64ToBytes(fresh.tx.base64Unsigned)); // the wallet shows, signs and submits; we never see a signed tx
      setSent(sig);
      setConfirming(false);
      void loadBalances(wallet);
    } catch (e) {
      setErr((e as Error).message || "The wallet rejected or failed the request");
    } finally {
      setBusy(null);
    }
  };

  const res = last?.res;
  const stale = !!last && last.paramsKey !== (res?.mode === "demo" ? keyFor("", "demo") : currentKey);
  const canSim = action === "open" ? Number(amount) > 0 && Number(hi) > Number(lo) : mint.length >= 32;
  const sim = res?.simulation;
  const fundsErr = sim?.err?.kind === "insufficient-funds";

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

      {wallet && (
        <div className="small muted" style={{ marginTop: 10 }} data-testid="balances">
          Wallet balances:{" "}
          {balances ? (
            <>
              <b>{formatSol(BigInt(balances.lamports))} SOL</b>
              {balances.tokens
                .filter((t) => !t.native)
                .map((t) => (
                  <span key={t.mint}>
                    {" · "}
                    <b>{formatUnitsUp(BigInt(t.raw), t.decimals)}</b> {t.symbol}
                  </span>
                ))}
            </>
          ) : balErr ? (
            <span className="neg">could not load ({balErr})</span>
          ) : (
            "loading…"
          )}
        </div>
      )}

      {res && sim && (
        <div className={`${styles.sim} ${sim.ok ? styles.simOk : styles.simBad}`} data-testid="sim-result">
          {res.mode === "demo" ? (
            <div className="warn small" style={{ margin: "0 0 8px" }}>
              <b>
                Simulated as <code title={res.simulatedAs}>{shortAddr(res.simulatedAs, 6)}</code>, not your wallet; read-only, no signing.
              </b>{" "}
              A real public mainnet wallet holding enough SOL and both pool tokens was found from chain data, so the Orca program logic runs end to end. This result does not mean your wallet can afford it.
            </div>
          ) : (
            <div className="small muted" style={{ marginBottom: 6 }}>
              Simulated as {wallet && res.simulatedAs === wallet ? "your wallet" : "preview address"} <code title={res.simulatedAs}>{shortAddr(res.simulatedAs, 6)}</code> (read-only RPC simulation; sigVerify off, blockhash replaced, confirmed commitment)
            </div>
          )}
          {stale && <div className="warn small">Inputs changed since this simulation. Simulate again before signing.</div>}
          <div style={{ fontWeight: 600 }} className={sim.ok ? "pos" : "neg"}>
            {sim.ok ? "Simulation succeeded (err: null)" : `Simulation failed: ${sim.err?.message ?? "unknown error"}`}
          </div>
          {!sim.ok && fundsErr && (
            <div className="small muted">This is expected for an empty wallet. The simulation ran against live mainnet state and the wallet cannot cover the transaction. Try the funded public wallet demo to see the program logic succeed.</div>
          )}
          <div className="kv small" style={{ marginTop: 8 }}>
            <div>Kind</div>
            <div>{res.tx.kind}</div>
            <div>Fee payer</div>
            <div>
              <code>{sim.feePayer}</code>
            </div>
            {res.tx.positionMint && (
              <>
                <div>Position mint (new, single use)</div>
                <div>
                  <code>{res.tx.positionMint}</code>
                </div>
              </>
            )}
            <div>Compute units consumed</div>
            <div>{sim.unitsConsumed?.toLocaleString() ?? "n/a"}</div>
            <div>Accounts referenced</div>
            <div>{sim.accountsReferenced}</div>
            <div>Slot</div>
            <div>{sim.slot.toLocaleString()}</div>
            <div>Instructions</div>
            <div>{res.tx.instructionCount}</div>
          </div>

          <h4 style={{ margin: "12px 0 0" }}>Decoded instructions</h4>
          <table className={styles.ixTable} data-testid="decoded-ix">
            <thead>
              <tr>
                <th>#</th>
                <th>Program</th>
                <th>Instruction</th>
                <th>Accounts</th>
                <th>Key accounts</th>
              </tr>
            </thead>
            <tbody>
              {res.tx.decoded.instructions.map((ix) => (
                <tr key={ix.index}>
                  <td>{ix.index}</td>
                  <td>{ix.programName ?? <code>{ix.program}</code>}</td>
                  <td>{ix.name ?? "n/a"}</td>
                  <td>{ix.accountCount}</td>
                  <td>
                    {Object.entries(ix.keyAccounts).length
                      ? Object.entries(ix.keyAccounts)
                          .filter(([k]) => ["whirlpool", "position", "positionMint"].includes(k))
                          .map(([k, v]) => (
                            <div key={k}>
                              {k}: <code title={v}>{shortAddr(v, 5)}</code>
                            </div>
                          ))
                      : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <details style={{ marginTop: 10 }}>
            <summary className="small">Simulation logs ({sim.logs.length} lines)</summary>
            <pre className={styles.logs} data-testid="sim-logs">
              {sim.logs.length ? sim.logs.join("\n") : "No logs: the transaction failed before any program ran."}
            </pre>
          </details>
          <details style={{ marginTop: 6 }}>
            <summary className="small">Details and transaction bytes</summary>
            <pre>{JSON.stringify(res.tx.details, null, 2)}</pre>
            {res.tx.base64Unsigned ? (
              <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{res.tx.base64Unsigned}</pre>
            ) : (
              <div className="small muted">The demo wallet's transaction is not exposed in signable form.</div>
            )}
          </details>
        </div>
      )}

      <div style={{ marginTop: 14 }} data-testid="send-guard">
        <button className={styles.sendBtn} disabled={!guard.ok || !!busy} onClick={() => setConfirming(true)} data-testid="sign-send">
          Sign &amp; send{action === "open" ? " (open position)" : " (close position)"}
        </button>
        {!guard.ok && (
          <ul className={styles.reasons} data-testid="guard-reasons">
            {guard.reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        )}
        {guard.ok && !confirming && <div className="small muted" style={{ marginTop: 6 }}>All checks passed. Clicking opens a confirmation step; nothing is sent until you confirm.</div>}
      </div>

      {confirming && guard.ok && res && res.tx.requirements && (
        <div className={styles.confirm} data-testid="confirm-box">
          <b>Confirm: this sends a real mainnet transaction from {shortAddr(wallet ?? "", 6)}.</b>
          <div className="kv small" style={{ marginTop: 8 }}>
            <div>Pool</div>
            <div>{snap.name}</div>
            <div>Action</div>
            <div>{res.tx.kind}</div>
            {res.tx.kind === "open-position" && (
              <>
                <div>Price range</div>
                <div>
                  {fmtNum(res.tx.details.rangeLo)} to {fmtNum(res.tx.details.rangeHi)} {snap.quote.symbol} per {snap.base.symbol}
                </div>
                <div>Tick range</div>
                <div>
                  {String(res.tx.details.tickLower)} to {String(res.tx.details.tickUpper)}
                </div>
                {res.tx.requirements.tokens.map((t) => (
                  <Row key={t.mint} k={`Up to ${t.symbol}`} v={formatUnitsUp(BigInt(t.maxRaw), t.decimals)} />
                ))}
                <div>Slippage</div>
                <div>{String(res.tx.details.slippageBps)} bps</div>
              </>
            )}
            <div>SOL for fees and rent (estimate)</div>
            <div>{formatSol(BigInt(res.tx.requirements.lamportsOverhead))} SOL</div>
          </div>
          <div className="row" style={{ marginTop: 10 }}>
            <button className={styles.danger} disabled={!!busy} onClick={() => void confirmAndSend()} data-testid="confirm-send">
              Confirm and open my wallet to sign
            </button>
            <button className="ghost" disabled={!!busy} onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
          <div className="small muted" style={{ marginTop: 6 }}>
            We re-simulate with a fresh blockhash first. Your wallet then shows the transaction and signs and submits it; the signed transaction never passes through our server.
          </div>
        </div>
      )}

      {sent && (
        <div className="warn small" data-testid="sent">
          Submitted by your wallet. Signature:{" "}
          <a href={`https://solscan.io/tx/${sent}`} target="_blank" rel="noreferrer">
            <code>{shortAddr(sent, 8)}</code>
          </a>
        </div>
      )}
    </section>
  );
}

const fmtNum = (v: unknown) => (typeof v === "number" ? Number(v.toPrecision(7)).toString() : String(v));
const Row = ({ k, v }: { k: string; v: string }) => (
  <>
    <div>{k}</div>
    <div>{v}</div>
  </>
);
