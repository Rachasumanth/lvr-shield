"use client";
// "My positions": a read-only listing of the connected wallet's Orca Whirlpool positions (GET /api/positions), each with a
// "Stage close" button that runs the same simulate-then-guard flow as the planner (CloseFlow). Renders for a connected wallet only.
import { Fragment, useCallback, useEffect, useState } from "react";
import type { PositionRow, PositionsResponse, WhatIfRow } from "@/lib/positions";
import { price as fmtPrice, usd } from "@/lib/format";
import { shortAddr } from "@/lib/walletGuard";
import { Model } from "./Badges";
import { CloseFlow, type CloseTarget } from "./stageFlow";
import { useWallet } from "./WalletProvider";
import styles from "./MyPositions.module.css";

const FOOTER = "Read-only listing; closing is built and simulated server-side and signed only in your wallet.";

const tok = (x: number | null) => {
  if (x === null || !Number.isFinite(x)) return "n/a";
  if (x === 0) return "0";
  const a = Math.abs(x);
  if (a >= 1000) return x.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (a >= 1) return x.toFixed(4);
  return x.toPrecision(4);
};
const pctSigned = (x: number | null) => (x === null ? "n/a" : `${x > 0 ? "+" : ""}${x.toFixed(1)}%`);
const aprPct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const STATE_LABEL: Record<PositionRow["state"], string> = { "in-range": "In range", "below-range": "Below range", "above-range": "Above range", unknown: "n/a" };
const STATE_CLASS: Record<PositionRow["state"], string> = { "in-range": styles.in, "below-range": styles.below, "above-range": styles.above, unknown: styles.unknown };

function useNarrow(maxPx = 640) {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(`(max-width:${maxPx}px)`);
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [maxPx]);
  return narrow;
}

const poolLabel = (p: PositionRow) => p.poolName ?? `${p.base.symbol} / ${p.quote.symbol}`;
const closeTarget = (p: PositionRow): CloseTarget => ({ positionMint: p.positionMint, poolName: poolLabel(p), base: p.base, quote: p.quote, flipped: p.flipped });

function Model_({ p }: { p: PositionRow }) {
  const m = p.model;
  if (m.status === "not-modeled") return <span className="muted small">{m.reason}</span>;
  if (m.status === "n/a") return <span className="muted small">{m.reason}</span>;
  return (
    <div data-testid="model-cell">
      <Model />
      <div style={{ marginTop: 4 }}>
        {m.inRange ? (
          <>
            <b className={m.netApr !== null && m.netApr < 0 ? "neg" : "pos"}>{aprPct(m.netApr)}</b> net / yr
            <div className="small muted">
              fees {aprPct(m.feeApr)} − LVR drag {aprPct(m.lvrDrag)}
            </div>
          </>
        ) : (
          <span className="small">Out of range: earns no fees and has no modeled LVR now (net 0%).</span>
        )}
      </div>
    </div>
  );
}

function WhatIf({ p }: { p: PositionRow }) {
  const rows = p.whatIf.rows;
  return (
    <div data-testid="what-if" title={p.whatIf.basis}>
      <b>What-if (stress test, not performance)</b> <Model>MODEL ESTIMATE</Model>
      {rows ? (
        <div className={styles.whatRow} style={{ marginTop: 4 }}>
          {rows.map((r: WhatIfRow) => (
            <span key={r.shockPct} className={styles.whatCell}>
              price {r.shockPct > 0 ? "+" : ""}
              {r.shockPct}%: value <b className={r.changePct !== null && r.changePct < 0 ? "neg" : "pos"}>{pctSigned(r.changePct)}</b>
              {r.valueUsd !== null && <> ({usd(r.valueUsd)})</>}, <span title="vs keeping the token amounts held now">{pctSigned(r.vsHoldingNowPct)} vs holding now</span>
            </span>
          ))}
        </div>
      ) : (
        <span className="muted small"> {p.whatIf.reason}</span>
      )}
      <div className="muted small" style={{ marginTop: 4 }}>
        Value if the price moved, same range and liquidity, against the amounts held now. Cost basis is not on-chain, so gain or loss since opening is not shown.
      </div>
    </div>
  );
}

function Fees({ p }: { p: PositionRow }) {
  return (
    <div title={p.fees.note}>
      <div>
        {tok(p.fees.base.amount)} {p.base.symbol}
      </div>
      <div>
        {tok(p.fees.quote.amount)} {p.quote.symbol}
      </div>
      {p.fees.usd !== null && <div className="small muted">{usd(p.fees.usd)}</div>}
      {!p.fees.pendingIncluded && <div className="small neg">pending fees since last update not included</div>}
    </div>
  );
}

function Amounts({ p }: { p: PositionRow }) {
  return (
    <div>
      <div>
        {tok(p.amounts.base.amount)} {p.base.symbol}
      </div>
      <div>
        {tok(p.amounts.quote.amount)} {p.quote.symbol}
      </div>
      <div className="small muted" title={p.valueUsdNote}>
        {p.valueUsd !== null ? usd(p.valueUsd) : "USD n/a"}
      </div>
    </div>
  );
}

function Range({ p }: { p: PositionRow }) {
  return (
    <div>
      <div>
        {fmtPrice(p.range.lo)} – {fmtPrice(p.range.hi)}
      </div>
      <div className="small muted">
        now {fmtPrice(p.price)} {p.quote.symbol} per {p.base.symbol}
      </div>
    </div>
  );
}

function CloseButton({ p, active, onClick }: { p: PositionRow; active: boolean; onClick: () => void }) {
  return (
    <>
      <button className={styles.stageBtn} disabled={!p.closeSupported} onClick={onClick} aria-expanded={active} data-testid="stage-close" title={p.closeUnsupportedReason ?? "Build and simulate closing this position (nothing is sent)"}>
        {active ? "Hide close" : "Stage close"}
      </button>
      {p.closeUnsupportedReason && <div className="small muted">{p.closeUnsupportedReason}</div>}
    </>
  );
}

export default function MyPositions() {
  const { connected } = useWallet();
  const wallet = connected?.address ?? null;
  const narrow = useNarrow();
  const [data, setData] = useState<PositionsResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [closing, setClosing] = useState<string | null>(null);

  const load = useCallback(async (owner: string, signal?: AbortSignal) => {
    setLoading(true);
    setErr(null);
    try {
      const r = await fetch(`/api/positions?owner=${encodeURIComponent(owner)}`, { signal });
      const j = await r.json().catch(() => ({ error: r.statusText }));
      if (!r.ok) throw new Error(j.error ?? r.statusText);
      setData(j as PositionsResponse);
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      setData(null);
      setErr((e as Error).message);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setData(null);
    setErr(null);
    setClosing(null);
    if (!wallet) return;
    const ac = new AbortController();
    void load(wallet, ac.signal);
    return () => ac.abort();
  }, [wallet, load]);

  if (!wallet) {
    return (
      <section className="card" style={{ marginTop: 16 }} data-testid="my-positions">
        <h3>My positions</h3>
        <p className="muted small" style={{ margin: 0 }} data-testid="my-positions-connect">
          Connect a wallet (button in the header) to list your Orca Whirlpool positions. {FOOTER}
        </p>
      </section>
    );
  }

  const positions = data?.positions ?? [];
  const usdSum = positions.reduce((a, p) => a + (p.valueUsd ?? 0), 0);
  const usdKnown = positions.filter((p) => p.valueUsd !== null).length;
  const toggle = (p: PositionRow) => setClosing((c) => (c === p.positionMint ? null : p.positionMint));
  const flow = (p: PositionRow) => (closing === p.positionMint ? <CloseFlow key={p.positionMint} target={closeTarget(p)} onDismiss={() => setClosing(null)} /> : null);

  return (
    <section className="card" style={{ marginTop: 16 }} data-testid="my-positions">
      <div className={styles.head}>
        <h3>My positions</h3>
        <code title={wallet}>{shortAddr(wallet, 6)}</code>
        <span className="spacer" style={{ flex: 1 }} />
        <button className="ghost" disabled={loading} onClick={() => void load(wallet)} data-testid="positions-refresh">
          {loading ? "Loading…" : "Refresh"}
        </button>
      </div>
      {loading && !data && <div className="muted small">Reading your positions from the chain… (can take several seconds)</div>}
      {err && (
        <div className="err small" data-testid="positions-error">
          Could not load positions: {err}
        </div>
      )}
      {data && (
        <div className={styles.sum} data-testid="positions-summary">
          {data.total === 0 ? "No Orca Whirlpool positions found for this wallet." : `${data.shown} of ${data.total} position${data.total === 1 ? "" : "s"} shown.`}
          {usdKnown > 0 && <> Value of curated-pool positions: {usd(usdSum)}{usdKnown < positions.length && ` (${positions.length - usdKnown} position${positions.length - usdKnown === 1 ? "" : "s"} without a USD price not included)`}.</>}
        </div>
      )}
      {data?.truncated && (
        <div className="warn small" data-testid="positions-truncated">
          {data.truncationNote}
        </div>
      )}

      {data && positions.length > 0 &&
        (narrow ? (
          <div className={styles.cards} data-testid="positions-cards">
            {positions.map((p) => (
              <div key={p.positionAddress} className={styles.pcard} data-testid="position-card">
                <div className={styles.top}>
                  <b>{poolLabel(p)}</b>
                  <span className={`${styles.badge} ${STATE_CLASS[p.state]}`} data-testid="state-badge">
                    {STATE_LABEL[p.state]}
                  </span>
                </div>
                <dl>
                  <dt>Range</dt>
                  <dd>
                    <Range p={p} />
                  </dd>
                  <dt>Amounts</dt>
                  <dd>
                    <Amounts p={p} />
                  </dd>
                  <dt>Uncollected fees</dt>
                  <dd>
                    <Fees p={p} />
                  </dd>
                  <dt>Modeled net yield</dt>
                  <dd>
                    <Model_ p={p} />
                  </dd>
                </dl>
                <div className={styles.whatBox}>
                  <WhatIf p={p} />
                </div>
                <div className={styles.act}>
                  <CloseButton p={p} active={closing === p.positionMint} onClick={() => toggle(p)} />
                </div>
                {flow(p)}
              </div>
            ))}
          </div>
        ) : (
          <div className={styles.wrap}>
            <table className={styles.tbl} data-testid="positions-table">
              <thead>
                <tr>
                  <th>Pool</th>
                  <th>Range (quote per base)</th>
                  <th>State</th>
                  <th>Liquidity now</th>
                  <th>Uncollected fees</th>
                  <th>Modeled net yield</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {positions.map((p) => (
                  <Fragment key={p.positionAddress}>
                    <tr data-testid="position-row">
                      <td>
                        <b>{poolLabel(p)}</b>
                        <div className="small muted">
                          <code title={p.positionMint}>{shortAddr(p.positionMint, 5)}</code>
                          {p.bundled && " · bundled"}
                        </div>
                      </td>
                      <td>
                        <Range p={p} />
                      </td>
                      <td>
                        <span className={`${styles.badge} ${STATE_CLASS[p.state]}`} data-testid="state-badge">
                          {STATE_LABEL[p.state]}
                        </span>
                      </td>
                      <td>
                        <Amounts p={p} />
                      </td>
                      <td>
                        <Fees p={p} />
                      </td>
                      <td>
                        <Model_ p={p} />
                      </td>
                      <td>
                        <CloseButton p={p} active={closing === p.positionMint} onClick={() => toggle(p)} />
                      </td>
                    </tr>
                    <tr className={styles.what}>
                      <td colSpan={7}>
                        <WhatIf p={p} />
                      </td>
                    </tr>
                    {closing === p.positionMint && (
                      <tr className={styles.flow}>
                        <td colSpan={7}>{flow(p)}</td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        ))}

      <div className={styles.note} data-testid="positions-footer">
        {FOOTER} Token amounts and fees are read from the chain; USD and [MODEL ESTIMATE] fields exist only for curated pools. Fees exclude Token-2022 transfer fees and rewards.
      </div>
    </section>
  );
}
