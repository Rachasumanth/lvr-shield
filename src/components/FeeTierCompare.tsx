"use client";
import { useEffect, useState } from "react";
import type { Compare } from "@/lib/compare";
import { feeBp, mult, pct, pct0, pctOrInsufficient, price, sci, usd } from "@/lib/format";
import { Measured, Model } from "./Badges";

const THIN_VOLUME_USD = 10_000;
const PRICE_GAP_PCT = 2;
const cls = (x: number) => (!Number.isFinite(x) ? "" : x >= 0 ? "pos" : "neg");

export default function FeeTierCompare({ address }: { address: string }) {
  const [data, setData] = useState<Compare | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setData(null);
    fetch(`/api/pools/${address}/compare`)
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? r.statusText);
        if (alive) setData(j);
      })
      .catch((e) => alive && setErr((e as Error).message));
    return () => {
      alive = false;
    };
  }, [address]);

  return (
    <section className="card" style={{ marginTop: 16 }}>
      <h3>Same pair, other pools / fee tiers {data && <span className="muted small">({data.pair}, Orca)</span>}</h3>
      {err && <div className="err">Failed to load comparison: {err}</div>}
      {!data && !err && <p className="muted">Deriving every fee-tier address of this pair on-chain, then pricing the pools CoinGecko indexes…</p>}
      {data && (
        <>
          {data.message && <div className="note small">{data.message}</div>}
          <div className="tablewrap">
          <table>
            <thead>
              <tr className="groups">
                <th />
                <th colSpan={4} className="gm">
                  MEASURED
                </th>
                <th colSpan={7} className="gx">
                  MODEL ESTIMATE (same ±{data.rangePct}% default range)
                </th>
              </tr>
              <tr className="cols">
                <th>Pool</th>
                <th className="sepm">TVL</th>
                <th>24h volume</th>
                <th title="Whirlpool account feeRate. On an adaptive-fee pool this is only the base fee; the fee the yield columns use is in the Fee used column.">Base fee (on-chain)</th>
                <th title="Effective L used for fees (24h volume-weighted harmonic mean over traded ticks); one-tick L now in the tooltip">Effective L</th>
                <th className="sepx">σ robust</th>
                <th title="Fee used by the yield columns: the base fee for static pools; for adaptive pools the effective fee (the curated pool: on-chain fee growth, else Orca 24h; siblings: Orca 24h fees/volume), † = unknown, base fee used, fee APR is a lower bound">Fee used</th>
                <th>Fee APR</th>
                <th>LVR drag</th>
                <th>Net APR</th>
                <th>Volume coverage</th>
                <th>Range half-width</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => {
                const thin = r.indexed && !((r.volume24hUsd ?? 0) >= THIN_VOLUME_USD);
                const onChainOnly = !r.indexed;
                const noYield = r.yieldNote != null;
                const priceGap = r.priceVsSelfPct != null && Math.abs(r.priceVsSelfPct) > PRICE_GAP_PCT;
                return (
                <tr key={r.address} style={thin || onChainOnly ? { opacity: 0.75 } : undefined}>
                  <td title={`${r.name}, price ${price(r.price)} ${r.priceVsSelfPct != null ? `(${r.priceVsSelfPct >= 0 ? "+" : ""}${r.priceVsSelfPct.toFixed(2)}% vs this pool)` : ""}; Whirlpool PDA fee-tier index ${r.feeTierIndex}`}>
                    {r.curated && !r.isSelf ? <a href={`/pool/${r.address}`}>{r.name}</a> : r.name} <span className="muted small">{r.address.slice(0, 4)}…{r.address.slice(-4)}</span> {r.isSelf && <span className="pill">this pool</span>}
                    {!r.curated && <span className="pill" title="Not in the curated list: read-only comparison, no staging offered">read-only</span>}
                    {thin && <span className="pill" title={`24h volume is under ${usd(THIN_VOLUME_USD)}. Fee APR scales with a tiny volume sample, so this estimate is unreliable.`}>thin: unreliable</span>}
                    {onChainOnly && <span className="pill" title={r.marketNote ?? ""}>on-chain only</span>}
                    {priceGap && <span className="pill" title="This pool's own price differs from the curated pool's by more than 2%: a stale or thin pool, do not trust its price">price {r.priceVsSelfPct! >= 0 ? "+" : ""}{r.priceVsSelfPct!.toFixed(1)}%</span>}
                  </td>
                  {onChainOnly ? (
                    <td className="sepm muted small" colSpan={2} title="CoinGecko pools/multi returned no TVL or 24h volume for this address. Nothing is estimated for it.">
                      {r.marketNote}
                    </td>
                  ) : (
                    <>
                      <td className="sepm" title="CoinGecko pools/multi reserve_in_usd">{usd(r.tvlUsd)}</td>
                      <td title="CoinGecko pools/multi volume_usd.h24">{usd(r.volume24hUsd)}</td>
                    </>
                  )}
                  <td>
                    {pct0(r.feeTierPct)} <span className="muted small">(tick {r.tickSpacing})</span> {r.adaptive && <span className="pill adaptive" title="Orca adaptive-fee pool: this is the base fee only">adaptive</span>}
                  </td>
                  <td title={`one-tick L now ${sci(r.activeL)}; ${r.lSource === "one-tick" ? `one-tick L used for fees: ${r.lNote ?? ""}` : r.lFlagged ? `unstable: one-tick L differs from effective L by ${(((r.lRatio ?? 1) - 1) * 100).toFixed(0)}%` : "effective L"}; on-chain slot ${r.slot}`}>
                    {Number.isFinite(r.effectiveL) ? sci(r.effectiveL) : r.lSource === "one-tick" ? sci(r.activeL) : "insufficient liquidity data"}
                    {r.lSource === "one-tick" && <span className="warnmark"> †</span>}
                    {r.lFlagged && <span className="warnmark liqflag"> ⚠L</span>}
                  </td>
                  {noYield ? (
                    <td className="sepx muted small" colSpan={6}>
                      {r.yieldNote}
                    </td>
                  ) : (
                    <>
                      <td className="sepx" title={r.sigmaSource}>
                        {pctOrInsufficient(r.sigma, 0)}
                        {r.sigmaSource.startsWith("pair") && <span className="warnmark"> †</span>}
                      </td>
                      <td title={r.feeSource}>
                        {feeBp(r.effectiveFeePct / 100)}
                        {r.feeLowerBound && <span className="warnmark"> †</span>}
                      </td>
                      <td>{r.feeLowerBound ? "≥ " : ""}{pct(r.feeApr)}</td>
                      <td>{pct(r.lvrDrag)}</td>
                      <td className={cls(r.netApr)}>{r.feeLowerBound ? "≥ " : ""}{pct(r.netApr)}</td>
                      <td className={Number.isFinite(r.volumeCoverage) ? (r.volumeCoverage >= 1 ? "pos" : "neg") : ""}>{mult(r.volumeCoverage)}</td>
                    </>
                  )}
                  <td>{pct0(r.rangePct, 1)}</td>
                </tr>
                );
              })}
            </tbody>
          </table>
          </div>
          <p className="muted small">
            <Measured /> columns: CoinGecko pool TVL and 24h volume (one <code>pools/multi</code> call); base fee read from each Whirlpool account on-chain (CoinGecko lists no fee tier for Orca pools); a pool marked adaptive charges more than its base fee. <Model /> columns use each pool's own effective liquidity (24h volume-weighted harmonic mean of its on-chain liquidity profile over the traded ticks; today's distribution is assumed to equal the last 24h's), fee used (the effective fee for adaptive pools, see the Fee used column) and 24h volume at the same default ±{data.rangePct}% range (snapped to its tick spacing), so rows are directly comparable. σ is each pool's own robust σ from its 5m candles; † marks a row that fell back to this pool's σ because its own candles had too few returns. A † next to the liquidity means that pool had too little tick or candle data for an effective L and the one-tick L was used (less reliable). ⚠L = one-tick L differs from the effective L by more than 25%. Rows are ranked by 24h volume, CoinGecko-indexed pools first, at most {data.maxSiblings} siblings. Siblings outside the curated list are read-only here. Rows with under {usd(THIN_VOLUME_USD)} of 24h volume are dimmed and marked "thin": a few dollars of volume cannot support a yield estimate. "On-chain only" pools exist on-chain but CoinGecko returns no TVL or volume for them: they get no yield estimate and no invented volume.
          </p>
          <p className="muted small" title="Pool addresses are PDAs: seeds [whirlpool, whirlpoolsConfig, mintA, mintB, fee tier index u16 LE]">
            Discovery: on-chain. {data.discovery.candidates} fee-tier addresses of this pair were derived from the Whirlpool PDA scheme and read in one RPC call{data.discovery.slot ? ` (slot ${data.discovery.slot})` : ""}: {data.discovery.found} other initialized pool{data.discovery.found === 1 ? "" : "s"}, {data.discovery.notInitialized} unused fee tier{data.discovery.notInitialized === 1 ? "" : "s"}. Config {data.discovery.configVerified ? "verified" : "NOT verified"} and this pool's own address {data.discovery.pdaVerified ? "re-derived from its mints, config and fee tier" : "NOT re-derived"}.
            {data.marketError && <> CoinGecko lookup failed: {data.marketError}.</>}
          </p>
          {data.skipped.length > 0 && (
            <details className="muted small">
              <summary>{data.skipped.length} other pool{data.skipped.length === 1 ? "" : "s"} of this pair not shown, and why</summary>
              <ul>
                {data.skipped.map((s) => (
                  <li key={s.address}>
                    {s.label ?? "pool"} <span className="muted">{s.address.slice(0, 4)}…{s.address.slice(-4)}</span>: {s.reason}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </section>
  );
}
