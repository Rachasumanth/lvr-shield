"use client";
import { useEffect, useState } from "react";
import type { Snapshot } from "@/lib/board";
import { bps, pct, pct0, usd } from "@/lib/format";

type Board = { asOf: string; poolsVerifiedAt: string; pools: Snapshot[]; errors: { name: string; error: string }[] };
type Filter = "all" | "spl" | "tokenized-stock";

export default function Home() {
  const [data, setData] = useState<Board | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");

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

  const rows = (data?.pools ?? []).filter((p) => filter === "all" || p.category === filter);
  const cls = (x: number) => (x >= 0 ? "pos" : "neg");

  return (
    <>
      <h1>Pool board</h1>
      <p className="muted">
        Curated Orca Whirlpool pools with verified minutely OHLCV and CoinGecko global reference coverage. Hypothetical position: ±10% range around the current price. LVR and net yield are model estimates, never measurements.
      </p>
      <div className="tabs">
        {(["all", "spl", "tokenized-stock"] as Filter[]).map((f) => (
          <button key={f} className={`tab ${filter === f ? "on" : ""}`} onClick={() => setFilter(f)}>
            {f === "all" ? "All" : f === "spl" ? "SPL pairs" : "Tokenized stocks"}
          </button>
        ))}
      </div>
      {err && <div className="err">Failed to load: {err}</div>}
      {!data && !err && <p className="muted">Loading live pool state (first load can take ~10s while caches warm)…</p>}
      {data && (
        <>
          <table>
            <thead>
              <tr className="groups">
                <th />
                <th colSpan={4} className="gm">
                  MEASURED
                </th>
                <th colSpan={5} className="gx">
                  MODEL ESTIMATE
                </th>
              </tr>
              <tr className="cols">
                <th>Pool</th>
                <th className="sepm">TVL</th>
                <th>24h volume</th>
                <th>Fee tier</th>
                <th>Divergence vs CG ref</th>
                <th className="sepx">σ (annualized)</th>
                <th>Fee APR</th>
                <th>LVR drag</th>
                <th>Net yield</th>
                <th>Out-of-range ({data.pools[0]?.model.downtime.horizonDays}d)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.address}>
                  <td>
                    <a href={`/pool/${p.address}`}>{p.name}</a> {p.category === "tokenized-stock" && <span className="pill">stock</span>}
                  </td>
                  <td className="sepm">{usd(p.measured.tvlUsd)}</td>
                  <td>{usd(p.measured.volume24hUsd)}</td>
                  <td>{pct0(p.measured.feeTierPct)}</td>
                  <td>{bps(p.measured.divergenceNowBps)}</td>
                  <td className="sepx">{pct(p.model.sigma, 0)}</td>
                  <td>{pct(p.model.yield.feeApr)}</td>
                  <td>{pct(p.model.yield.lvrDrag)}</td>
                  <td className={cls(p.model.yield.netApr)}>{pct(p.model.yield.netApr)}</td>
                  <td>{pct(p.model.downtime.simulatedOutOfRange, 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">
            As of {new Date(data.asOf).toLocaleTimeString()} · pool set verified {new Date(data.poolsVerifiedAt).toLocaleString()} · refreshes every 60s. Divergence = onchain pool price vs the CoinGecko Global Multi-Venue / Multi-Issuer Reference Price.
          </p>
          {data.errors.length > 0 && <div className="warn small">Some pools failed to load and are hidden: {data.errors.map((e) => e.name).join(", ")}</div>}
        </>
      )}
    </>
  );
}
