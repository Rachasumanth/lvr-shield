"use client";
// The simulate-then-guard flow shared by StagePanel (open or close by pasted mint) and MyPositions (close a listed position).
// Nothing here signs on its own: signing happens only inside the user's wallet, after an explicit click on "Confirm", and only when canSend() passes.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StagedTx } from "@/lib/stage";
import type { SimulationResult } from "@/lib/simulate";
import { canSend, formatSol, formatUnitsUp, shortAddr, toGuardBalances, type Balances } from "@/lib/walletGuard";
import { base64ToBytes } from "@/lib/walletStandard";
import { useWallet } from "./WalletProvider";
import styles from "./wallet.module.css";

export type SimResponse = {
  mode: "wallet" | "demo";
  simulatedAs: string;
  readOnly: true;
  tx: Omit<StagedTx, "base64Unsigned"> & { base64Unsigned: string | null };
  demoWallet: { address: string; lamports: string; baseRaw: string; quoteRaw: string } | null;
  simulation: SimulationResult;
};
export type BalancesResponse = { owner: string; pool: string | null; lamports: string; tokens: { mint: string; symbol: string; decimals: number; raw: string; native: boolean }[] };
type Last = { res: SimResponse; paramsKey: string; at: number };

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  const j = await r.json().catch(() => ({ error: r.statusText }));
  if (!r.ok) throw new Error(j.error ?? r.statusText);
  return j as T;
}
const post = <T,>(url: string, body: unknown) => api<T>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export type StageFlowOpts = {
  /** The signer-side address (connected wallet) or null. */
  wallet: string | null;
  /** The address simulated as: the wallet, or a preview address. */
  owner: string;
  /** Request body for /api/stage/simulate (without `mode`). */
  buildParams: (who: string) => Record<string, unknown>;
  /** Read-only balances endpoint for the wallet. */
  balancesUrl: (who: string) => string;
  /** Balances and the last simulation reset when this changes (e.g. wallet + pool). */
  resetKey: string;
};

export function useStageFlow(o: StageFlowOpts) {
  const { canSignAndSend, signAndSend } = useWallet();
  const { wallet, owner } = o;
  const optsRef = useRef(o);
  optsRef.current = o;
  const [last, setLast] = useState<Last | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [balances, setBalances] = useState<BalancesResponse | null>(null);
  const [balErr, setBalErr] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [sent, setSent] = useState<string | null>(null);

  const keyFor = (who: string, mode: string) => JSON.stringify([mode, o.buildParams(who)]);
  const currentKey = keyFor(owner, "wallet");

  const loadBalances = useCallback(async (who: string) => {
    setBalErr(null);
    try {
      setBalances(await api<BalancesResponse>(optsRef.current.balancesUrl(who)));
    } catch (e) {
      setBalances(null);
      setBalErr((e as Error).message);
    }
  }, []);

  // Balances for the connected wallet (read-only; once per wallet/pool, and again after each simulation).
  const lastWallet = useRef<string | null>(null);
  useEffect(() => {
    const key = wallet ? `${wallet}:${o.resetKey}` : null;
    if (key === lastWallet.current) return;
    lastWallet.current = key;
    setBalances(null);
    setLast(null);
    setSent(null);
    setConfirming(false);
    if (wallet) void loadBalances(wallet);
  }, [wallet, o.resetKey, loadBalances]);

  const simulate = async (mode: "wallet" | "demo"): Promise<SimResponse | null> => {
    setBusy(mode === "demo" ? "Finding a funded public wallet and simulating… (first run can take a few seconds)" : "Building and simulating…");
    setErr(null);
    setSent(null);
    setConfirming(false);
    try {
      const body = mode === "demo" ? { ...o.buildParams(""), mode, owner: undefined } : { ...o.buildParams(owner), mode };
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [last, balances, wallet, canSignAndSend, currentKey]);

  const confirmAndSend = async () => {
    if (!wallet || !guard.ok) return;
    setBusy("Re-simulating with a fresh blockhash, then opening your wallet…");
    setErr(null);
    try {
      // The blockhash in the staged transaction expires after ~1 minute: rebuild and re-simulate right before signing.
      const fresh = await post<SimResponse>("/api/stage/simulate", { ...o.buildParams(wallet), mode: "wallet" });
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
  return { wallet, last, res, sim: res?.simulation, err, busy, balances, balErr, confirming, setConfirming, sent, guard, stale, simulate, confirmAndSend, currentKey };
}
export type StageFlow = ReturnType<typeof useStageFlow>;

export function BalancesLine({ flow }: { flow: StageFlow }) {
  const { balances, balErr } = flow;
  return (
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
  );
}

export function SimResultView({ flow }: { flow: StageFlow }) {
  const { res, sim, wallet, stale } = flow;
  if (!res || !sim) return null;
  const fundsErr = sim.err?.kind === "insufficient-funds";
  return (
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
          <code style={{ wordBreak: "break-all" }}>{sim.feePayer}</code>
        </div>
        {res.tx.positionMint && (
          <>
            <div>{res.tx.kind === "close-position" ? "Position mint" : "Position mint (new, single use)"}</div>
            <div>
              <code style={{ wordBreak: "break-all" }}>{res.tx.positionMint}</code>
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
      <div style={{ overflowX: "auto" }}>
        <table className={styles.ixTable} data-testid="decoded-ix" style={{ minWidth: 520 }}>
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
      </div>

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
  );
}

const fmtNum = (v: unknown) => (typeof v === "number" ? Number(v.toPrecision(7)).toString() : String(v));
const Row = ({ k, v }: { k: string; v: string }) => (
  <>
    <div>{k}</div>
    <div>{v}</div>
  </>
);

/** Sign & send button (disabled with reasons unless the guard passes), the confirmation step and the submitted signature. */
export function SendGuardView({ flow, kindLabel, poolName, quoteSymbol, baseSymbol }: { flow: StageFlow; kindLabel: "open position" | "close position"; poolName: string; quoteSymbol: string; baseSymbol?: string }) {
  const { guard, busy, confirming, setConfirming, wallet, res, confirmAndSend, sent } = flow;
  return (
    <>
      <div style={{ marginTop: 14 }} data-testid="send-guard">
        <button className={styles.sendBtn} disabled={!guard.ok || !!busy} onClick={() => setConfirming(true)} data-testid="sign-send">
          Sign &amp; send ({kindLabel})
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
            <div>{poolName}</div>
            <div>Action</div>
            <div>{res.tx.kind}</div>
            {res.tx.kind === "open-position" && (
              <>
                <div>Price range</div>
                <div>
                  {fmtNum(res.tx.details.rangeLo)} to {fmtNum(res.tx.details.rangeHi)} {quoteSymbol} per {baseSymbol}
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
            {res.tx.kind === "close-position" && (
              <>
                <div>Position mint</div>
                <div>
                  <code title={res.tx.positionMint}>{shortAddr(res.tx.positionMint ?? "", 6)}</code>
                </div>
                <div>Effect</div>
                <div>Withdraws all liquidity, collects fees, burns the position NFT</div>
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
    </>
  );
}

export type CloseTarget = {
  positionMint: string;
  poolName: string;
  base: { symbol: string; decimals: number };
  quote: { symbol: string; decimals: number };
  /** Orca token A is the quote token (flipped pool): the SDK quote lists amounts in Orca A/B order. */
  flipped: boolean;
};

/** Close one listed position: simulate as the connected wallet (automatically, read-only), show the result, then the guarded Sign & send. */
export function CloseFlow({ target, onDismiss }: { target: CloseTarget; onDismiss: () => void }) {
  const { connected } = useWallet();
  const wallet = connected?.address ?? null;
  const flow = useStageFlow({
    wallet,
    owner: wallet ?? "",
    buildParams: (who) => ({ action: "close", owner: who, positionMint: target.positionMint }),
    balancesUrl: (who) => `/api/positions/sol?owner=${encodeURIComponent(who)}`,
    resetKey: target.positionMint,
  });
  const started = useRef<string | null>(null);
  useEffect(() => {
    // Read-only server-side simulation, started once per position and wallet; it never signs or sends.
    if (!wallet || started.current === `${wallet}:${target.positionMint}`) return;
    started.current = `${wallet}:${target.positionMint}`;
    void flow.simulate("wallet");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet, target.positionMint]);

  const q = flow.res?.tx.details.quote as { tokenEstA?: string; tokenMinA?: string; tokenEstB?: string; tokenMinB?: string } | undefined;
  const f = flow.res?.tx.details.feesQuote as { feeOwedA?: string; feeOwedB?: string } | undefined;
  const fmt = (raw: string | undefined, dec: number) => (raw === undefined ? "n/a" : formatUnitsUp(BigInt(raw), dec));
  const [bk, qk] = target.flipped ? (["B", "A"] as const) : (["A", "B"] as const);

  return (
    <div className={styles.sim} style={{ marginTop: 10 }} data-testid="close-flow">
      <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
        <b>
          Close {target.poolName} position <code title={target.positionMint}>{shortAddr(target.positionMint, 5)}</code>
        </b>
        <span className="row" style={{ gap: 8 }}>
          <button className="ghost" disabled={!!flow.busy || !wallet} onClick={() => void flow.simulate("wallet")} data-testid="close-resimulate">
            Simulate again
          </button>
          <button className="ghost" onClick={onDismiss} data-testid="close-dismiss">
            Hide
          </button>
        </span>
      </div>
      <p className="muted small" style={{ margin: "6px 0" }}>
        Built and simulated on our server as your wallet (read-only). Closing withdraws all liquidity, collects fees and burns the position NFT. Signing happens only in your wallet.
      </p>
      {flow.busy && <div className="muted small">{flow.busy}</div>}
      {flow.err && <div className="err small">{flow.err}</div>}
      {q && (
        <div className="small" data-testid="close-expected">
          Expected from this transaction (SDK quote; minimum at 1% slippage tolerance in brackets):{" "}
          <b>
            {fmt(q[`tokenEst${bk}`], target.base.decimals)} {target.base.symbol}
          </b>{" "}
          ({fmt(q[`tokenMin${bk}`], target.base.decimals)}) and{" "}
          <b>
            {fmt(q[`tokenEst${qk}`], target.quote.decimals)} {target.quote.symbol}
          </b>{" "}
          ({fmt(q[`tokenMin${qk}`], target.quote.decimals)}), plus fees {fmt(f?.[`feeOwed${bk}`], target.base.decimals)} {target.base.symbol} and {fmt(f?.[`feeOwed${qk}`], target.quote.decimals)} {target.quote.symbol}.
        </div>
      )}
      {wallet && <BalancesLine flow={flow} />}
      <SimResultView flow={flow} />
      <SendGuardView flow={flow} kindLabel="close position" poolName={target.poolName} quoteSymbol={target.quote.symbol} baseSymbol={target.base.symbol} />
    </div>
  );
}
