"use client";
import { useCallback, useEffect, useState } from "react";
import type { Snapshot } from "@/lib/board";
import type { StressRow } from "@/lib/lvr";
import type { StagedTx } from "@/lib/stage";
import { bps, num2, pct, pct0, price, sci, usd } from "@/lib/format";
import { Measured, Model } from "./Badges";

const cls = (x: number) => (x >= 0 ? "pos" : "neg");

export default function PoolView({ address }: { address: string }) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [lo, setLo] = useState("");
  const [hi, setHi] = useState("");
  const [horizon, setHorizon] = useState("7");
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (range?: { lo: string; hi: string }) => {
      setBusy(true);
      try {
        const qs = new URLSearchParams({ horizon });
        if (range) {
          qs.set("lo", range.lo);
          qs.set("hi", range.hi);
        }
        const r = await fetch(`/api/pools/${address}?${qs}`);
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? r.statusText);
        setSnap(j);
        setErr(null);
        if (!range) {
          setLo(String(+j.model.range.lo.toPrecision(6)));
          setHi(String(+j.model.range.hi.toPrecision(6)));
        }
      } catch (e) {
        setErr((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [address, horizon],
  );

  useEffect(() => {
    load();
  }, [load]);

  if (err && !snap) return <div className="err">Failed to load pool: {err}</div>;
  if (!snap) return <p className="muted">Loading live pool state…</p>;
  const m = snap.measured;
  const md = snap.model;
  const ins = snap.inspection;
  const q = snap.quote.symbol;
  const b = snap.base.symbol;

  return (
    <>
      <p>
        <a href="/">← Board</a>
      </p>
      <h1>
        {snap.name} {snap.category === "tokenized-stock" && <span className="pill">tokenized stock</span>}
      </h1>
      <p className="muted small">
        <code>{snap.address}</code> · Orca Whirlpool · as of {new Date(snap.asOf).toLocaleTimeString()}
      </p>
      {err && <div className="err">{err}</div>}

      <div className="grid2">
        <section className="card measured">
          <h3>
            <Measured /> Observed data
          </h3>
          <div className="kv">
            <div>Pool TVL</div>
            <div>{usd(m.tvlUsd)}</div>
            <div>24h volume</div>
            <div>{usd(m.volume24hUsd)}</div>
            <div>Fee tier ({m.feeTierSource})</div>
            <div>{pct0(m.feeTierPct)}</div>
            <div>
              Pool price (onchain, {q} per {b})
            </div>
            <div>{price(m.onchainPrice)}</div>
            <div>CoinGecko pool price</div>
            <div>{price(m.coingeckoPoolPrice)}</div>
            <div>CoinGecko Global Multi-Venue / Multi-Issuer Reference Price</div>
            <div>{price(m.referencePrice)}</div>
            <div>Divergence now (pool vs reference)</div>
            <div>{bps(m.divergenceNowBps)}</div>
            <div>Divergence 24h: mean |Δ| / p95 |Δ| ({m.divergence24h.n} samples)</div>
            <div>
              {num2(m.divergence24h.meanAbsBps, 1)} / {num2(m.divergence24h.p95AbsBps, 1)} bps
            </div>
            <div>Mean signed divergence 24h</div>
            <div>{bps(m.divergence24h.meanBps)}</div>
            <div>Price change 24h</div>
            <div className={cls(m.priceChange24hPct)}>{pct0(m.priceChange24hPct)}</div>
            <div>Active tick / spacing</div>
            <div>
              {m.activeTick} / {m.tickSpacing}
            </div>
          </div>
        </section>

        <section className="card model">
          <h3>
            <Model /> Model output (not measured)
          </h3>
          <div className="kv">
            <div>σ annualized (realized, 5m candles, {ins.lookback.days}d)</div>
            <div>{pct(md.sigma, 1)}</div>
            <div>Hypothetical range ({pct0(md.range.pct, 1)} half-width)</div>
            <div>
              {price(md.range.lo)} – {price(md.range.hi)}
            </div>
            <div>Estimated LVR drag (annualized, % of position)</div>
            <div>{pct(md.yield.lvrDrag)}</div>
            <div>Modeled fee APR (in range)</div>
            <div>{pct(md.yield.feeApr)}</div>
            <div>
              <b>Projected net yield (Fee APR − Modeled LVR)</b>
            </div>
            <div className={cls(md.yield.netApr)}>
              <b>{pct(md.yield.netApr)}</b>
            </div>
            <div>Break-even σ</div>
            <div>{pct(md.yield.breakevenSigma, 0)}</div>
            <div>Active-liquidity LVR per day</div>
            <div>
              {usd(md.lvrUsdPerDayActive)} ({sci(md.lvrQuotePerDayActive)} {q})
            </div>
            <div>Simulated out-of-range time ({md.downtime.horizonDays}d GBM)</div>
            <div>{pct(md.downtime.simulatedOutOfRange, 0)}</div>
            <div>Replay out-of-range time (24h windows, recorded prices)</div>
            <div>{pct(md.downtime.replayOutOfRange, 0)}</div>
          </div>
          {!md.yield.inRange && <div className="warn small">This range does not contain the current price: modeled fees and LVR are both 0.</div>}
        </section>
      </div>

      {snap.category === "tokenized-stock" && <RegimeCard snap={snap} />}

      <details className="drawer">
        <summary>Formula &amp; Inputs (inspection drawer)</summary>
        <div className="inner">
          <p>
            <code>{ins.formula}</code>
          </p>
          <div className="kv">
            <div>P ({ins.units.split(";")[0].replace("P = ", "")})</div>
            <div>{price(ins.P)}</div>
            <div>P in Orca orientation (token B per token A){ins.flipped ? " (inverted vs. display)" : ""}</div>
            <div>{price(ins.PorcaOrientation)}</div>
            <div>sqrtPrice (Q64.64)</div>
            <div>
              <code>{ins.sqrtPriceX64}</code>
            </div>
            <div>Active L (raw u128)</div>
            <div>
              <code>{ins.Lactive_raw}</code>
            </div>
            <div>Active L (real units)</div>
            <div>{sci(ins.Lactive_real)}</div>
            <div>Active tick / spacing</div>
            <div>
              {ins.activeTick} / {ins.tickSpacing}
            </div>
            <div>Active tick-array bounds (ticks)</div>
            <div>
              {ins.activeTickBounds.lower} … {ins.activeTickBounds.upper}
            </div>
            <div>Active tick-array bounds (price)</div>
            <div>
              {price(ins.activeTickBounds.priceLower)} … {price(ins.activeTickBounds.priceUpper)}
            </div>
            <div>Hypothetical position tick bounds (Orca A/B ticks)</div>
            <div>
              {ins.positionTickBounds.lower} … {ins.positionTickBounds.upper}
            </div>
            <div>Lookback window</div>
            <div>
              {ins.lookback.days}d of {ins.lookback.candle} candles ({ins.lookback.candles}) {ins.lookback.from?.slice(0, 16)} → {ins.lookback.to?.slice(0, 16)}
            </div>
            <div>σ annualized</div>
            <div>{pct(ins.sigmaAnnualized, 2)}</div>
            <div>Fee rate (LP+protocol) / protocol share</div>
            <div>
              {pct(ins.feeRate, 3)} / {num2(ins.protocolFeeRatePct, 1)}%
            </div>
            <div>24h volume in {q}, annualized (×365)</div>
            <div>{sci(ins.volumeQuotePerYear)}</div>
          </div>
          <h4>Assumptions</h4>
          <ul>
            {ins.assumptions.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
          <h4>Raw CoinGecko JSON fields used (pool and OHLCV)</h4>
          <pre>{JSON.stringify(ins.coingeckoFields, null, 2)}</pre>
          <h4>Raw CoinGecko JSON fields used (Global Multi-Venue / Multi-Issuer Reference)</h4>
          <pre>{JSON.stringify(ins.referenceFields, null, 2)}</pre>
        </div>
      </details>

      <Planner snap={snap} lo={lo} hi={hi} setLo={setLo} setHi={setHi} horizon={horizon} setHorizon={setHorizon} onApply={() => load({ lo, hi })} busy={busy} />
      <Staging snap={snap} lo={lo} hi={hi} />
    </>
  );
}

function RegimeCard({ snap }: { snap: Snapshot }) {
  const reg = snap.model.sigmaByRegime;
  const div = snap.measured.divergenceByRegime;
  const names: Record<string, string> = { "us-market-hours": "US market hours (Mon–Fri 09:30–16:00 ET)", "off-hours": "Off-hours (weekday nights)", weekend: "Weekend" };
  return (
    <section className="card" style={{ marginTop: 16 }}>
      <h3>Regime split (timestamp-based, {snap.inspection.lookback.days}d)</h3>
      <table>
        <thead>
          <tr>
            <th>Regime</th>
            <th>
              σ annualized <Model>MODEL INPUT</Model>
            </th>
            <th>
              Mean |divergence| <Measured />
            </th>
            <th>
              p95 |divergence| <Measured />
            </th>
            <th>Samples</th>
          </tr>
        </thead>
        <tbody>
          {Object.keys(names).map((k) => (
            <tr key={k}>
              <td>{names[k]}</td>
              <td>{pct(reg?.[k]?.sigma, 0)}</td>
              <td>{num2(div?.[k]?.meanAbsBps, 1)} bps</td>
              <td>{num2(div?.[k]?.p95AbsBps, 1)} bps</td>
              <td>{div?.[k]?.n ?? 0}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">Regimes come from timestamps only. Exchange holidays are not modeled and fall into the weekday regimes. Reference series is hourly at 7d resolution.</p>
    </section>
  );
}

function Planner(props: { snap: Snapshot; lo: string; hi: string; setLo: (s: string) => void; setHi: (s: string) => void; horizon: string; setHorizon: (s: string) => void; onApply: () => void; busy: boolean }) {
  const { snap, lo, hi } = props;
  const [rows, setRows] = useState<StressRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [run, setRun] = useState(false);
  const P = snap.inspection.P;

  const preset = (pctW: number) => {
    props.setLo(String(+(P * (1 - pctW / 100)).toPrecision(6)));
    props.setHi(String(+(P * (1 + pctW / 100)).toPrecision(6)));
  };
  const go = async () => {
    setRun(true);
    setErr(null);
    try {
      const r = await fetch("/api/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: snap.address, lo: Number(lo), hi: Number(hi), horizonDays: Number(props.horizon) }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? r.statusText);
      setRows(j.rows);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setRun(false);
    }
  };
  return (
    <section className="card model" style={{ marginTop: 16 }}>
      <h3>
        <Model /> Stress planner
      </h3>
      <div className="row">
        <label>
          Range low ({snap.quote.symbol})
          <input value={lo} onChange={(e) => props.setLo(e.target.value)} inputMode="decimal" />
        </label>
        <label>
          Range high ({snap.quote.symbol})
          <input value={hi} onChange={(e) => props.setHi(e.target.value)} inputMode="decimal" />
        </label>
        <label>
          Horizon (days)
          <input value={props.horizon} onChange={(e) => props.setHorizon(e.target.value)} inputMode="numeric" style={{ width: 80 }} />
        </label>
        {[2, 5, 10, 25].map((w) => (
          <button key={w} className="ghost" onClick={() => preset(w)}>
            ±{w}%
          </button>
        ))}
        <button className="ghost" onClick={props.onApply} disabled={props.busy}>
          Recompute card
        </button>
        <button className="primary" onClick={go} disabled={run}>
          {run ? "Running…" : "Run stress scenarios"}
        </button>
      </div>
      {err && <div className="err">{err}</div>}
      {rows && (
        <table style={{ marginTop: 12 }}>
          <thead>
            <tr>
              <th>Scenario</th>
              <th>Price</th>
              <th>Position state</th>
              <th>Base share</th>
              <th>Value vs entry holdings</th>
              <th>Fee APR</th>
              <th>LVR drag</th>
              <th>Net</th>
              <th>Out-of-range time</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.label}>
                <td>{r.label}</td>
                <td>{price(r.price)}</td>
                <td>{r.state}</td>
                <td>{pct(r.baseShare, 0)}</td>
                <td className={cls(r.valueVsHodlPct)}>{pct0(r.valueVsHodlPct, 1)}</td>
                <td>{pct(r.feeApr)}</td>
                <td>{pct(r.lvrDrag)}</td>
                <td className={cls(r.netApr)}>{pct(r.netApr)}</td>
                <td>{pct(r.downtime.outOfRangeFraction, 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted small">Out of range the position holds 100% of one asset and earns 0 fees and 0 LVR. All figures are model estimates under the assumptions in the Formula &amp; Inputs drawer.</p>
    </section>
  );
}

function Staging({ snap, lo, hi }: { snap: Snapshot; lo: string; hi: string }) {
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
