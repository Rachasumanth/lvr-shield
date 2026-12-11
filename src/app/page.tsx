"use client";
import { useEffect, useState } from "react";
import type { Snapshot } from "@/lib/board";
import { divergenceCell, divergenceTip, duration, feeBp, feeCheckTip, feeRatioCell, feeTip, liqTip, mult, pct, pct0, pctOrInsufficient, usd } from "@/lib/format";

type Board = { asOf: string; poolsVerifiedAt: string; pools: Snapshot[]; errors: { name: string; error: string }[]; refresh?: { ageSec: number; stale: boolean; refreshing: boolean; backgroundPrewarm: boolean; freshWindowSec: number; lastError: string | null; consecutiveFailures: number } };
type Filter = "all" | "spl" | "tokenized-stock";
type SortKey = "net" | "coverage" | "tvl" | "volume";
const SORTS: Record<SortKey, { label: string; get: (p: Snapshot) => number }> = {
  net: { label: "Net yield (high to low)", get: (p) => p.model.yield.netApr },
  coverage: { label: "Volume coverage (high to low)", get: (p) => p.model.yield.volumeCoverage },
  tvl: { label: "TVL (high to low)", get: (p) => p.measured.tvlUsd },
  volume: { label: "24h volume (high to low)", get: (p) => p.measured.volume24hUsd },
};

export default function Home() {
  const [data, setData] = useState<Board | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<SortKey>("net");

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch("/api/pools");
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? r.statusText);
        if (alive) {
          setData(j);
          setErr(null);
        }
      } catch (e) {
        if (alive) setErr((e as Error).message);
      }
    };
    load();
    const id = setInterval(load, 60_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  const key = (p: Snapshot) => {
    const v = SORTS[sort].get(p);
    return Number.isFinite(v) ? v : -Infinity; // pools with no estimate sort last
  };
  const rows = (data?.pools ?? []).filter((p) => filter === "all" || p.category === filter).sort((a, b) => key(b) - key(a));
  const slotList = rows.map((p) => p.model.liquidity.slot).filter((x) => x > 0);
  const slots = slotList.length ? ([Math.min(...slotList), Math.max(...slotList)] as const) : null;
  const cls = (x: number) => (!Number.isFinite(x) ? "" : x >= 0 ? "pos" : "neg");

  return (
    <>
      <h1>Pool board</h1>
      <p className="muted">
        Curated Orca Whirlpool pools whose minutely OHLCV and CoinGecko global reference coverage were checked offline (date at the bottom, not re-checked at runtime). Hypothetical position: ±10% range around the current price. LVR and net yield are model estimates, never measurements. σ is a noise-robust estimate (30-minute subsampled realized variance), not the raw 5-minute figure.
      </p>
      <div className="tabs">
        {(["all", "spl", "tokenized-stock"] as Filter[]).map((f) => (
          <button key={f} className={`tab ${filter === f ? "on" : ""}`} onClick={() => setFilter(f)}>
            {f === "all" ? "All" : f === "spl" ? "SPL pairs" : "Tokenized stocks"}
          </button>
        ))}
        <label className="muted small" style={{ marginLeft: 12 }}>
          Rank by{" "}
          <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} aria-label="Rank pools by">
            {(Object.keys(SORTS) as SortKey[]).map((k) => (
              <option key={k} value={k}>
                {SORTS[k].label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {err && <div className="err">Failed to load: {err}</div>}
      {!data && !err && <p className="muted">Loading live pool state (first load can take ~10s while caches warm)…</p>}
      {data && (
        <>
          <div className="tablewrap">
          <table>
            <thead>
              <tr className="groups">
                <th />
                <th colSpan={4} className="gm">
                  MEASURED
                </th>
                <th colSpan={9} className="gx">
                  MODEL ESTIMATE
                </th>
              </tr>
              <tr className="cols">
                <th>Pool</th>
                <th className="sepm">TVL</th>
                <th>24h volume</th>
                <th title="The Whirlpool account's static feeRate. On adaptive-fee pools (marked adaptive) this is only the BASE fee; the effective fee the model uses is in the 'Fee used' column.">Base fee</th>
                <th title="Mean absolute difference between the pool close and the CoinGecko Global Multi-Venue / Multi-Issuer Reference Price, last 24h">Divergence 24h (mean |bps|)</th>
                <th className="sepx" title="Annualized, 30-minute subsampled realized variance averaged over 6 offsets of 5-minute candles">σ robust (annualized)</th>
                <th title="The fee rate the yield model uses (f_eff). Static pools: the base fee. Adaptive pools: base fee × the on-chain measured multiplier over the trailing fee-growth window (≥ 6h), else Orca's public 24h fees/volume, else the base fee flagged as a lower bound (†).">Fee used</th>
                <th title="LP fee × 24h volume ÷ effective liquidity L_eff (volume-weighted harmonic mean of the on-chain liquidity profile over the ticks traded in the last 24h), per unit of position value, while in range. ⚠L = |L_eff ÷ one-tick L − 1| > 25%.">Fee APR</th>
                <th>LVR drag</th>
                <th>Net yield</th>
                <th title="Daily volume at which fee APR = LVR drag at the current σ, effective L and fee tier (independent of range width)">Breakeven volume / day</th>
                <th title="Actual 24h volume ÷ breakeven volume. Above 1× the pool covers its LVR at the current σ.">Volume coverage</th>
                <th title="Fee check: the fee per unit of liquidity the chain actually paid (fee_growth_global delta, MEASURED) ÷ the modeled one (base fee × volume ÷ L_eff) over the same trailing window. 'short' = window under 6h, informational only.">Fee check (chain ÷ model)</th>
                <th>Out-of-range {data.pools[0]?.model.downtime.horizonDays}d (simulated)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => {
                const si = p.model.sigmaInfo;
                const cov = p.model.yield.volumeCoverage;
                return (
                  <tr key={p.address}>
                    <td>
                      <a href={`/pool/${p.address}`}>{p.name}</a> {p.category === "tokenized-stock" && <span className="pill">stock</span>}
                    </td>
                    <td className="sepm">{usd(p.measured.tvlUsd)}</td>
                    <td>{usd(p.measured.volume24hUsd)}</td>
                    <td title={feeTip(p.model.fee)}>
                      {pct0(p.measured.feeTierPct)} {p.model.fee.adaptive && <span className="pill adaptive" title="Orca adaptive-fee pool: this is the base fee only">adaptive</span>}
                    </td>
                    <td title={divergenceTip(p.measured.divergence24h)}>{divergenceCell(p.measured.divergence24h)}</td>
                    <td className="sepx" title={si.flagged ? `Robust σ differs from the CoinGecko reference-series σ (${pctOrInsufficient(si.reference, 0)}) by ${si.robustVsReferencePct?.toFixed(0)}%` : `Reference-series σ ${pctOrInsufficient(si.reference, 0)}; naive 5m σ ${pctOrInsufficient(si.naive5m, 0)} (noisy)`}>
                      {pctOrInsufficient(p.model.sigma, 0)} {si.flagged && <span className="warnmark">⚠</span>}
                    </td>
                    <td title={feeTip(p.model.fee)}>
                      {feeBp(p.model.fee.effectiveFeeRate)}
                      {p.model.fee.adaptive && <span className="muted small"> ({p.model.fee.multiplier.toFixed(2)}×)</span>}
                      {p.model.fee.lowerBound && <span className="warnmark" aria-label="lower bound"> †</span>}
                      {p.model.fee.clamp && <span className="warnmark" aria-label="clamped"> ⚑</span>}
                    </td>
                    <td title={liqTip(p.model.liquidity) + " " + feeTip(p.model.fee)}>
                      {p.model.liquidity.status === "ok" ? <>{p.model.fee.lowerBound ? "≥ " : ""}{pct(p.model.yield.feeApr)}</> : <span className="muted small">insufficient liquidity data</span>}
                      {p.model.liquidity.flagged && <span className="warnmark liqflag" aria-label="one-tick liquidity unstable"> ⚠L</span>}
                    </td>
                    <td>{pct(p.model.yield.lvrDrag)}</td>
                    <td className={cls(p.model.yield.netApr)}>{p.model.fee.lowerBound && Number.isFinite(p.model.yield.netApr) ? "≥ " : ""}{pct(p.model.yield.netApr)}</td>
                    <td>{usd(p.model.breakevenVolumeUsdPerDay)}{p.model.fee.lowerBound && <span className="warnmark"> †</span>}</td>
                    <td className={Number.isFinite(cov) ? (cov >= 1 ? "pos" : "neg") : ""}>{p.model.fee.lowerBound && Number.isFinite(cov) ? "≥ " : ""}{mult(cov)}</td>
                    <td title={feeCheckTip(p.feeCheck)}>
                      {feeRatioCell(p.feeCheck)}
                      {p.feeCheck.ratio != null && p.feeCheck.window && !p.feeCheck.sufficient && <span className="muted small"> short ({duration(p.feeCheck.window.lengthSec)})</span>}
                      {p.feeCheck.ratio != null && p.feeCheck.window && p.feeCheck.sufficient && <span className="muted small"> ({duration(p.feeCheck.window.lengthSec)})</span>}
                    </td>
                    <td>{pct(p.model.downtime.simulatedOutOfRange, 0)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
          <p className="muted small">
            As of {new Date(data.asOf).toLocaleTimeString()}{data.refresh ? ` (${duration(data.refresh.ageSec)} old${data.refresh.stale ? ", refreshing" : ""})` : ""} · pool set verified {new Date(data.poolsVerifiedAt).toLocaleString()} · this page polls every 60s; the server rebuilds the board {data.refresh?.backgroundPrewarm ? `in the background about every ${Math.round(data.refresh.freshWindowSec / 60)} min` : "on demand"} and serves the last good one in between, so the as-of time above is the real age of these numbers. Fee columns: "Base fee" is the Whirlpool account's static feeRate (MEASURED); 7 tokenized-stock pools are Orca adaptive-fee pools (marked adaptive), whose real fee is higher, so "Fee used" is their effective fee (base × measured multiplier, see the tooltip for the source). † = the effective fee could not be determined, fee APR, net yield and coverage are then lower bounds (≥). ⚑ = multiplier hit the [1, 6] clamp. "Fee check" = on-chain fee per unit liquidity ÷ modeled (≈1 validates L_eff; "short" = window under 6h).{slots && <> On-chain state (pool account + tick arrays) read at slots {slots[0]}–{slots[1]}, one shared read per pool (the pool page uses the same read for the same as-of time).</>} Divergence = pool 5-minute closes vs the CoinGecko Global Multi-Venue / Multi-Issuer Reference Price (n/a = too few aligned samples). ⚠ = robust σ differs from the reference-series σ by more than 25%. ⚠L = the one-tick liquidity in the pool account differs from the effective liquidity over the traded ticks by more than 25% (liquidity near the price is concentrated at few ticks), so a one-tick fee APR would be misleading; the table uses the effective figure. Fee APR assumes today's liquidity distribution equals the one present over the last 24h.
          </p>
          {data.refresh?.lastError && data.refresh.consecutiveFailures > 0 && <div className="warn small">Last background refresh failed ({data.refresh.consecutiveFailures}×): showing the last good board.</div>}
          {data.errors.length > 0 && <div className="warn small">Some pools failed to load and are hidden: {data.errors.map((e) => e.name).join(", ")}</div>}
        </>
      )}
    </>
  );
}
