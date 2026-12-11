"use client";
import MyPositions from "@/components/MyPositions";
import { useEffect, useState } from "react";
import { useCallback } from "react";
import type { SizedPool } from "@/lib/boardData";
import { rankRows } from "@/lib/dataQuality";
import { divergenceCell, divergenceTip, duration, feeBp, feeCheckTip, feeRatioCell, feeTip, liqTip, mult, pct, pct0, pctOrInsufficient, usd } from "@/lib/format";
import { DEFAULT_SIZE_USD, SIZE_OPTIONS } from "@/lib/sizing";
import DataQualityBadges from "@/components/DataQualityBadges";

const SIZE_KEY = "lvr-shield:size"; // localStorage
const sizeLabel = (d: number) => `$${d / 1000}K`;
const validSize = (x: unknown): x is number => typeof x === "number" && (SIZE_OPTIONS as readonly number[]).includes(x);

type Board = { asOf: string; poolsVerifiedAt: string; size: number; pools: SizedPool[]; errors: { name: string; error: string }[]; refresh?: { ageSec: number; stale: boolean; refreshing: boolean; backgroundPrewarm: boolean; freshWindowSec: number; lastError: string | null; consecutiveFailures: number } };
type Filter = "all" | "spl" | "tokenized-stock";
type SortKey = "net" | "coverage" | "tvl" | "volume";
const SORTS: Record<SortKey, { label: string; get: (p: SizedPool) => number }> = {
  net: { label: "Net yield at the selected size (high to low)", get: (p) => p.sized.netApr },
  coverage: { label: "Volume coverage at the selected size (high to low)", get: (p) => p.sized.volumeCoverage },
  tvl: { label: "TVL (high to low)", get: (p) => p.measured.tvlUsd },
  volume: { label: "24h volume (high to low)", get: (p) => p.measured.volume24hUsd },
};

export default function Home() {
  const [data, setData] = useState<Board | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<SortKey>("net");
  const [size, setSizeState] = useState<number | null>(null); // null until the URL / localStorage have been read (client only)

  // Initial size: ?size= in the URL, else localStorage, else the default. Invalid values are ignored.
  useEffect(() => {
    const fromUrl = Number(new URLSearchParams(window.location.search).get("size"));
    let stored: number = NaN;
    try {
      stored = Number(window.localStorage.getItem(SIZE_KEY));
    } catch {
      /* storage unavailable */
    }
    setSizeState(validSize(fromUrl) ? fromUrl : validSize(stored) ? stored : DEFAULT_SIZE_USD);
  }, []);
  const setSize = useCallback((d: number) => {
    setSizeState(d);
    try {
      window.localStorage.setItem(SIZE_KEY, String(d));
    } catch {
      /* storage unavailable */
    }
    const u = new URL(window.location.href);
    u.searchParams.set("size", String(d));
    window.history.replaceState(null, "", u);
  }, []);

  useEffect(() => {
    if (size === null) return;
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch(`/api/pools?size=${size}`);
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
  }, [size]);

  const key = (p: SizedPool) => {
    const v = SORTS[sort].get(p);
    return Number.isFinite(v) ? v : -Infinity; // pools with no estimate sort last
  };
  const filtered = (data?.pools ?? []).filter((p) => filter === "all" || p.category === filter);
  // Net-yield sort: pools with a "bad" data-quality flag go below the clean ones (never hidden). Other sorts ignore data quality.
  const rows = sort === "net" ? rankRows(filtered, (p) => p.sized.netApr, (p) => p.dataQuality) : [...filtered].sort((a, b) => key(b) - key(a));
  const shownSize = data?.size ?? size ?? DEFAULT_SIZE_USD;
  const nBad = filtered.filter((p) => p.dataQuality?.worst === "bad").length;
  const slotList = rows.map((p) => p.model.liquidity.slot).filter((x) => x > 0);
  const slots = slotList.length ? ([Math.min(...slotList), Math.max(...slotList)] as const) : null;
  const cls = (x: number) => (!Number.isFinite(x) ? "" : x >= 0 ? "pos" : "neg");

  return (
    <>
      <h1>Pool board</h1>
      <p className="muted">
        Curated Orca Whirlpool pools{data ? <> (pool set verified on {data.poolsVerifiedAt.slice(0, 10)}, not re-verified at runtime)</> : null}. Hypothetical position: ±10% range around the current price, deposit {usd(shownSize)} (change it with “Position size”: the fee share is ell ÷ (L_eff + ell), so a deposit that is large for the pool dilutes its own fees). LVR and net yield are model estimates, never measurements. σ is a noise-robust estimate (30-minute subsampled realized variance), not the raw 5-minute figure.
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
        <label className="muted small sizebox">
          Position size{" "}
          <select value={size ?? DEFAULT_SIZE_USD} onChange={(e) => setSize(Number(e.target.value))} aria-label="Position size in USD" data-testid="size-select">
            {SIZE_OPTIONS.map((d) => (
              <option key={d} value={d}>
                {sizeLabel(d)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {sort === "net" && (
        <p className="muted small" data-testid="rank-note">
          Ranked by net yield for a {usd(shownSize)} deposit; pools with data-quality problems are ranked last{nBad > 0 ? ` (${nBad} now)` : ""}, never hidden. Badges next to a pool name show which check fired (hover for the numbers).
        </p>
      )}
      {err && <div className="err">Failed to load: {err}</div>}
      {!data && !err && <p className="muted">Loading live pool state (first load can take ~10s while caches warm)…</p>}
      {data && (
        <>
          <div className="tablewrap">
          <table className="board">
            <thead>
              <tr className="groups">
                <th />
                <th colSpan={4} className="gm">
                  MEASURED
                </th>
                <th colSpan={10} className="gx">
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
                <th title={`LP fee × 24h volume ÷ (effective liquidity L_eff + the liquidity of a ${usd(shownSize)} deposit), per unit of position value, while in range. L_eff = volume-weighted harmonic mean of the on-chain liquidity profile over the ticks traded in the last 24h. ⚠L = |L_eff ÷ one-tick L − 1| > 25%.`}>Fee APR @ {sizeLabel(shownSize)}</th>
                <th title={`Fee APR at ${usd(shownSize)} ÷ fee APR of an infinitesimal position = L_eff ÷ (L_eff + ell). 1.00 = no dilution. ⚑ = the deposit is more than 10% of the pool's TVL.`}>Dilution @ {sizeLabel(shownSize)}</th>
                <th>LVR drag</th>
                <th title="Fee APR at the selected size minus LVR drag. LVR per unit of your liquidity does not depend on size; only the fee share does.">Net yield @ {sizeLabel(shownSize)}</th>
                <th title={`Daily pool volume at which net yield = 0 for a ${usd(shownSize)} deposit at the current σ, effective L and fee tier. For an infinitesimal position this does not depend on range width; at finite size it does (ell per dollar grows as the range narrows).`}>Breakeven volume / day</th>
                <th title="Actual 24h volume ÷ breakeven volume at the selected size. Above 1× the pool covers its LVR at the current σ.">Volume coverage</th>
                <th title="Fee check: the fee per unit of liquidity the chain actually paid (fee_growth_global delta, MEASURED) ÷ the modeled one (base fee × volume ÷ L_eff) over the same trailing window. 'short' = window under 6h, informational only.">Fee check (chain ÷ model)</th>
                <th>Out-of-range {data.pools[0]?.model.downtime.horizonDays}d (simulated)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => {
                const si = p.model.sigmaInfo;
                const z = p.sized;
                const cov = z.volumeCoverage;
                return (
                  <tr key={p.address} className={p.dataQuality?.worst === "bad" ? "dq-bad" : ""} data-dq={p.dataQuality?.worst ?? "ok"}>
                    <td data-label="Pool" data-key="pool">
                      <a href={`/pool/${p.address}`}>{p.name}</a> {p.category === "tokenized-stock" && <span className="pill">stock</span>}
                      <DataQualityBadges dq={p.dataQuality} />
                    </td>
                    <td data-label="TVL" className="sepm">{usd(p.measured.tvlUsd)}</td>
                    <td data-label="24h volume">{usd(p.measured.volume24hUsd)}</td>
                    <td data-label="Base fee" title={feeTip(p.model.fee)}>
                      {pct0(p.measured.feeTierPct)} {p.model.fee.adaptive && <span className="pill adaptive" title="Orca adaptive-fee pool: this is the base fee only">adaptive</span>}
                    </td>
                    <td data-label="Divergence 24h" title={divergenceTip(p.measured.divergence24h)}>{divergenceCell(p.measured.divergence24h)}</td>
                    <td data-label="σ robust" className="sepx" title={si.flagged ? `Robust σ differs from the CoinGecko reference-series σ (${pctOrInsufficient(si.reference, 0)}) by ${si.robustVsReferencePct?.toFixed(0)}%` : `Reference-series σ ${pctOrInsufficient(si.reference, 0)}; naive 5m σ ${pctOrInsufficient(si.naive5m, 0)} (noisy)`}>
                      {pctOrInsufficient(p.model.sigma, 0)} {si.flagged && <span className="warnmark">⚠</span>}
                    </td>
                    <td data-label="Fee used (f_eff)" title={feeTip(p.model.fee)}>
                      {feeBp(p.model.fee.effectiveFeeRate)}
                      {p.model.fee.adaptive && <span className="muted small"> ({p.model.fee.multiplier.toFixed(2)}×)</span>}
                      {p.model.fee.lowerBound && <span className="warnmark" aria-label="lower bound"> †</span>}
                      {p.model.fee.clamp && <span className="warnmark" aria-label="clamped"> ⚑</span>}
                    </td>
                    <td data-label="Fee APR" title={liqTip(p.model.liquidity) + " " + feeTip(p.model.fee)}>
                      {p.model.liquidity.status === "ok" ? <>{p.model.fee.lowerBound ? "≥ " : ""}{pct(z.feeApr)}</> : <span className="muted small">insufficient liquidity data</span>}
                      {p.model.liquidity.flagged && <span className="warnmark liqflag" aria-label="one-tick liquidity unstable"> ⚠L</span>}
                    </td>
                    <td data-label="Dilution" title={Number.isFinite(z.dilution) ? `A ${usd(z.depositUsd)} deposit adds liquidity ell = ${z.ell.toExponential(2)} to the pool's L_eff ${p.model.liquidity.status === "ok" ? p.model.liquidity.Leff.toExponential(2) : "n/a"}: it earns ${pct(z.feeShare, 2)} of the in-range fees, so fee APR is ${pct(z.dilution, 0)} of the infinitesimal-position figure (${pct(p.model.yield.feeApr)}; net ${pct(p.model.yield.netApr)}).${z.tvlNote ? ` ${z.tvlNote} (${usd(z.depositUsd)} of ${usd(p.measured.tvlUsd)} TVL).` : ""}` : "n/a: no effective-liquidity estimate"}>
                      {Number.isFinite(z.dilution) ? `×${z.dilution.toFixed(2)}` : "n/a"}
                      {z.tvlFlag && <span className="dilflag" title={z.tvlNote ?? undefined} aria-label={z.tvlNote ?? "deposit is more than 10% of TVL"}> ⚑ {(z.depositShareOfTvl * 100).toFixed(0)}% of TVL</span>}
                    </td>
                    <td data-label="LVR drag">{pct(p.model.yield.lvrDrag)}</td>
                    <td data-label="Net yield" data-key="net" className={cls(z.netApr)} title={`Infinitesimal position: ${pct(p.model.yield.netApr)}`}>{p.model.fee.lowerBound && Number.isFinite(z.netApr) ? "≥ " : ""}{pct(z.netApr)}</td>
                    <td data-label="Breakeven volume / day">{usd(z.breakevenVolumeUsdPerDay)}{p.model.fee.lowerBound && <span className="warnmark"> †</span>}</td>
                    <td data-label="Volume coverage" className={Number.isFinite(cov) ? (cov >= 1 ? "pos" : "neg") : ""}>{p.model.fee.lowerBound && Number.isFinite(cov) ? "≥ " : ""}{mult(cov)}</td>
                    <td data-label="Fee check" title={feeCheckTip(p.feeCheck)}>
                      {feeRatioCell(p.feeCheck)}
                      {p.feeCheck.ratio != null && p.feeCheck.window && !p.feeCheck.sufficient && <span className="muted small"> short ({duration(p.feeCheck.window.lengthSec)})</span>}
                      {p.feeCheck.ratio != null && p.feeCheck.window && p.feeCheck.sufficient && <span className="muted small"> ({duration(p.feeCheck.window.lengthSec)})</span>}
                    </td>
                    <td data-label="Out-of-range (simulated)">{pct(p.model.downtime.simulatedOutOfRange, 0)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
          <p className="muted small">
            As of {new Date(data.asOf).toLocaleTimeString()}{data.refresh ? ` (${duration(data.refresh.ageSec)} old${data.refresh.stale ? ", refreshing" : ""})` : ""} · pool set verified on {data.poolsVerifiedAt.slice(0, 10)} (not re-verified at runtime) · this page polls every 60s; the server rebuilds the board {data.refresh?.backgroundPrewarm ? `in the background about every ${Math.round(data.refresh.freshWindowSec / 60)} min` : "on demand"} and serves the last good one in between, so the as-of time above is the real age of these numbers. Fee columns: "Base fee" is the Whirlpool account's static feeRate (MEASURED); 7 tokenized-stock pools are Orca adaptive-fee pools (marked adaptive), whose real fee is higher, so "Fee used" is their effective fee (base × measured multiplier, see the tooltip for the source). † = the effective fee could not be determined, fee APR, net yield and coverage are then lower bounds (≥). ⚑ = multiplier hit the [1, 6] clamp. "Fee check" = on-chain fee per unit liquidity ÷ modeled (≈1 validates L_eff; "short" = window under 6h).{slots && <> On-chain state (pool account + tick arrays) read at slots {slots[0]}–{slots[1]}, one shared read per pool (the pool page uses the same read for the same as-of time).</>} Divergence = pool 5-minute closes vs the CoinGecko Global Multi-Venue / Multi-Issuer Reference Price (n/a = too few aligned samples). ⚠ = robust σ differs from the reference-series σ by more than 25%. ⚠L = the one-tick liquidity in the pool account differs from the effective liquidity over the traded ticks by more than 25% (liquidity near the price is concentrated at few ticks), so a one-tick fee APR would be misleading; the table uses the effective figure. Fee APR assumes today's liquidity distribution equals the one present over the last 24h. Position size: Fee APR, Dilution, Net yield, Breakeven volume and Volume coverage are for the selected deposit; a deposit adds liquidity ell and earns ell ÷ (L_eff + ell) of the in-range fees, while LVR per unit of your liquidity is unchanged. ⚑ in Dilution = the deposit is more than 10% of the pool's TVL. The Net yield tooltip shows the infinitesimal-position figure. Data-quality badges (hover for numbers): stale = newest 5m candle older than 30 min (bad: 2 h); price gap = CoinGecko pool price vs on-chain price above 50 bps (bad: 200); volume = h24 volume vs the sum of the 5m candles differs by more than 15% (bad: 40%); turnover = 24h volume above 5× TVL (bad: 10×); low TVL = under $25K; σ outliers = σ changes by more than 15% without the largest 0.1% of returns (bad: 40%; the headline σ is not changed); coverage = under 90% of the last 24h's 5-minute intervals have a candle.
          </p>
          {data.refresh?.lastError && data.refresh.consecutiveFailures > 0 && <div className="warn small">Last background refresh failed ({data.refresh.consecutiveFailures}×): showing the last good board.</div>}
          {data.errors.length > 0 && <div className="warn small">Some pools failed to load and are hidden: {data.errors.map((e) => e.name).join(", ")}</div>}
        </>
      )}
      <MyPositions />
    </>
  );
}
