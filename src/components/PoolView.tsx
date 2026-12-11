"use client";
import { useCallback, useEffect, useState } from "react";
import type { Snapshot } from "@/lib/board";
import type { StressRow } from "@/lib/lvr";
import { bps, divergenceCell, divergenceTip, duration, feeBp, feeCheckTip, feeTip, liqFlagText, liqTip, mult, num2, pct, pct0, pctOrInsufficient, price, sci, tickArraySpan, tickArrayStart, usd } from "@/lib/format";
import { DQ } from "@/lib/dataQuality";
import { DEFAULT_SIZE_USD, DEPOSIT_MAX_USD, DEPOSIT_MIN_USD, SIZE_OPTIONS, sizeAwareStatement, sizedYieldOf, sizeTable } from "@/lib/sizing";
import type { RegimeYieldRow } from "@/lib/regimeYield";
import { Measured, Model } from "./Badges";
import DataQualityBadges from "./DataQualityBadges";
import StagePanel from "./StagePanel";
import FeeTierCompare from "./FeeTierCompare";

const cls = (x: number) => (!Number.isFinite(x) ? "" : x >= 0 ? "pos" : "neg");

export default function PoolView({ address }: { address: string }) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [lo, setLo] = useState("");
  const [hi, setHi] = useState("");
  const [horizon, setHorizon] = useState("7");
  const [horizonApplied, setHorizonApplied] = useState("7"); // the horizon box is applied 0.6 s after typing stops (every distinct value is a custom, rate-limited request)
  const [busy, setBusy] = useState(false);
  const [depositText, setDepositText] = useState(String(DEFAULT_SIZE_USD));
  const depositNum = Number(depositText);
  const deposit = Number.isFinite(depositNum) && depositNum >= DEPOSIT_MIN_USD && depositNum <= DEPOSIT_MAX_USD ? depositNum : DEFAULT_SIZE_USD;
  useEffect(() => {
    const t = setTimeout(() => setHorizonApplied(horizon), 600);
    return () => clearTimeout(t);
  }, [horizon]);

  const load = useCallback(
    async (range?: { lo: string; hi: string }) => {
      setBusy(true);
      try {
        const qs = new URLSearchParams({ horizon: horizonApplied });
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
    [address, horizonApplied],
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
  const sz = sizedYieldOf(snap, deposit);

  return (
    <>
      <p>
        <a href="/">← Board</a>
      </p>
      <h1>
        {snap.name} {snap.category === "tokenized-stock" && <span className="pill">tokenized stock</span>} <DataQualityBadges dq={snap.dataQuality} />
      </h1>
      <p className="muted small">
        <code>{snap.address}</code> · Orca Whirlpool · as of {new Date(snap.asOf).toLocaleTimeString()} · on-chain slot {snap.model.liquidity.slot} · shares the board's per-pool on-chain read while that read is under 60s old (the board itself is rebuilt in the background, see its as-of time)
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
            <div title={m.feeTierSource}>{m.fee.adaptive ? "Base fee (Orca Whirlpool account feeRate)" : "Fee tier (Orca Whirlpool account feeRate)"}</div>
            <div title={m.feeTierSource}>
              {pct0(m.feeTierPct)} <span className="muted small">({feeBp(m.fee.baseFeePct / 100)})</span> {m.fee.adaptive && <span className="pill adaptive">adaptive-fee pool</span>}
            </div>
            <div>Pool fee type (fee_tier_index_seed vs tick spacing)</div>
            <div>
              {m.fee.adaptive ? `Adaptive: seed ${m.fee.feeTierIndexSeed} ≠ tick spacing ${m.fee.tickSpacing}. The account's feeRate is only the base fee; the fee charged is base + a volatility-driven adaptive part.` : `Static: seed ${m.fee.feeTierIndexSeed} = tick spacing ${m.fee.tickSpacing}. The feeRate is the fee charged.`}
            </div>
            {m.fee.adaptive && (
              <>
                <div title="From the pool's Oracle account (volatility accumulator, control factor, tick-group size), via Orca's published formula, as of the on-chain read. It is what a swap at the read time that stays in the current tick group would pay on top of the base fee.">Current adaptive fee (instantaneous)</div>
                <div>
                  {m.fee.current ? (
                    <>
                      +{feeBp(m.fee.current.adaptiveFeeRate)} on top of the base fee → {feeBp(m.fee.current.totalFeeRate)} total
                      <div className="muted small">
                        volatility accumulator {m.fee.current.volatilityAccumulator.toLocaleString("en-US")} at the last swap, {m.fee.current.nextAccumulator.toLocaleString("en-US")} for the next one ({m.fee.current.nextBranch === "decay" ? "decayed" : m.fee.current.nextBranch === "high-frequency" ? "no decay: swaps within the 30 s filter" : "reset"}); reference age {duration(m.fee.current.referenceAgeSec)}; at the last-swap accumulator {feeBp(m.fee.current.adaptiveFeeRateAtLastSwap)}; max {feeBp(((m.fee.current.controlFactor * (m.fee.current.maxVolatilityAccumulator * m.fee.current.tickGroupSize) ** 2) / (100_000 * 10_000 ** 2)) / 1_000_000)} adaptive
                      </div>
                    </>
                  ) : (
                    "n/a (Oracle account unavailable)"
                  )}
                </div>
              </>
            )}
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
            <div title={divergenceTip(m.divergence24h)}>Divergence 24h: mean |Δ| / p95 |Δ|</div>
            <div title={divergenceTip(m.divergence24h)}>
              {m.divergence24h.sufficient ? `${divergenceCell(m.divergence24h)} / ${num2(m.divergence24h.p95AbsBps, 1)} bps (${m.divergence24h.n} samples)` : `n/a (${m.divergence24h.n} aligned samples, need ${m.divergence24h.minSamples})`}
            </div>
            <div>Mean signed divergence 24h</div>
            <div>{m.divergence24h.sufficient ? bps(m.divergence24h.meanBps) : "n/a"}</div>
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
            <div>σ annualized (robust: 30m subsampled RV, {ins.lookback.days}d)</div>
            <div>{pctOrInsufficient(md.sigma, 1)}</div>
            <div>Hypothetical range ({pct0(md.range.pct, 1)} half-width)</div>
            <div>
              {price(md.range.lo)} – {price(md.range.hi)}
            </div>
            <div>Estimated LVR drag (annualized, % of position)</div>
            <div>{pct(md.yield.lvrDrag)}</div>
            <div title={feeTip(md.fee)}>{md.fee.adaptive ? "Effective fee used by the model (f_eff)" : "Fee used by the model"}</div>
            <div title={feeTip(md.fee)}>
              {feeBp(md.fee.effectiveFeeRate)}
              {md.fee.adaptive && (
                <span className="muted small">
                  {" "}
                  = {md.fee.multiplier.toFixed(2)}× base ({feeBp(md.fee.baseFeeRate)}){md.fee.clamp ? ` ⚑ clamped from ${md.fee.rawMultiplier?.toFixed(2)}×` : ""}
                </span>
              )}
              <div className="muted small">
                {md.fee.sourceLabel}
                {md.fee.orca24h != null && md.fee.source !== "orca-24h" && ` · cross-check: Orca public 24h fees/volume ${feeBp(md.fee.orca24h)}`}
              </div>
            </div>
            <div title={liqTip(md.liquidity)}>Modeled fee APR, infinitesimal position (in range, effective L{md.fee.lowerBound ? ", lower bound" : ""})</div>
            <div title={liqTip(md.liquidity)}>
              {md.liquidity.status === "ok" ? <>{md.fee.lowerBound ? "≥ " : ""}{pct(md.yield.feeApr)}</> : "insufficient liquidity data"}
              {md.liquidity.flagged && <span className="warnmark liqflag"> ⚠L</span>}
            </div>
            <div>Liquidity: effective L_eff (24h traded ticks) / one-tick L_now</div>
            <div>
              {md.liquidity.status === "ok" ? `${sci(md.liquidity.Leff)} / ${sci(md.liquidity.Lnow)} (×${md.liquidity.ratio.toFixed(2)})` : `n/a / ${sci(md.liquidity.Lnow)}`}
            </div>
            <div title="Fee share = ell ÷ (L_eff + ell), where ell is the liquidity your deposit adds in this range. LVR per unit of your liquidity does not depend on size.">Modeled fee APR at a {usd(sz.depositUsd)} deposit (fee share {pct(sz.feeShare, 2)}, dilution ×{Number.isFinite(sz.dilution) ? sz.dilution.toFixed(2) : "n/a"})</div>
            <div>
              {md.liquidity.status === "ok" ? <>{md.fee.lowerBound ? "≥ " : ""}{pct(sz.feeApr)}</> : "insufficient liquidity data"}
              {sz.tvlFlag && <span className="dilflag"> ⚑ {sz.tvlNote}</span>}
            </div>
            <div>
              <b>Projected net yield at a {usd(sz.depositUsd)} deposit (Fee APR − Modeled LVR)</b>
            </div>
            <div className={cls(sz.netApr)} data-testid="net-at-size">
              <b>{md.fee.lowerBound && Number.isFinite(sz.netApr) ? "≥ " : ""}{pct(sz.netApr)}</b>
              <span className="muted small"> (infinitesimal position: {pct(md.yield.netApr)})</span>
              {md.fee.adaptive && Number.isFinite(md.yieldAtBaseFee.netApr) && <span className="muted small"> (with the base fee only, infinitesimal: {pct(md.yieldAtBaseFee.netApr)})</span>}
            </div>
            <div>Break-even σ (infinitesimal position)</div>
            <div>{pct(md.yield.breakevenSigma, 0)}</div>
            <div>Break-even daily volume (net yield = 0, infinitesimal position)</div>
            <div>{usd(md.breakevenVolumeUsdPerDay)} <span className="muted small">({usd(sz.breakevenVolumeUsdPerDay)} at {usd(sz.depositUsd)})</span></div>
            <div>Volume coverage (24h volume ÷ break-even, infinitesimal position)</div>
            <div className={Number.isFinite(md.yield.volumeCoverage) ? (md.yield.volumeCoverage >= 1 ? "pos" : "neg") : ""}>{mult(md.yield.volumeCoverage)}</div>
            <div>Active-liquidity LVR per day</div>
            <div>
              {usd(md.lvrUsdPerDayActive)} per day, if all active liquidity were one position
            </div>
          </div>
          <SizeTable snap={snap} deposit={deposit} />
          {md.fee.lowerBound && <div className="warn small">⚑ {md.fee.sourceLabel}. This pool charges an adaptive fee above its base fee, so the fee APR, net yield, volume coverage and break-even figures above use the base fee only and understate the pool.{md.fee.note ? ` (${md.fee.note})` : ""}</div>}
          {md.fee.clamp && <div className="warn small">⚑ {md.fee.note}: the multiplier was clamped, so the effective fee is a bound, not a measurement.</div>}
          {!md.yield.inRange && <div className="warn small">This range does not contain the current price: modeled fees and LVR are both 0.</div>}
          {md.liquidity.status !== "ok" && <div className="warn small">{md.liquidity.reason}. The fee side needs the effective liquidity, so fee APR, net yield and break-even volume are not shown; LVR drag does not depend on pool liquidity and is still shown.</div>}
          {md.liquidity.flagged && <div className="sigma-warn small">⚠ {liqFlagText(md.liquidity)}</div>}
          {md.sigmaInfo.flagged && (
            <div className="sigma-warn small">
              ⚠ Robust σ ({pctOrInsufficient(md.sigmaInfo.robust, 0)}) differs from the CoinGecko reference-series σ ({pctOrInsufficient(md.sigmaInfo.reference, 0)}) by {md.sigmaInfo.robustVsReferencePct?.toFixed(0)}% over the same window (threshold 25%). The pool price may be noisier, staler or moving differently than the global reference; treat LVR figures with extra caution.
            </div>
          )}
        </section>
      </div>

      <DataQualityCard snap={snap} />
      <FeeCheckCard snap={snap} />
      <DowntimeCard snap={snap} />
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
            <div>Active L at the current tick, L_now (real units; shown; the headline fee uses L_eff, and only sibling and regime rows with too little data fall back to it, marked †)</div>
            <div>{sci(ins.Lactive_real)}</div>
            <div>Effective L, L_eff (real units; used for fees)</div>
            <div>{md.liquidity.status === "ok" ? sci(ins.Lfee_real) : "insufficient liquidity data"}</div>
            <div>Active tick / spacing</div>
            <div>
              {ins.activeTick} / {ins.tickSpacing}
            </div>
            <div>Active tick range (current tick spacing interval, ticks)</div>
            <div>
              {ins.activeTickBounds.lower} … {ins.activeTickBounds.upper}
            </div>
            <div>Active tick range (current tick spacing interval, price)</div>
            <div>
              {price(ins.activeTickBounds.priceLower)} … {price(ins.activeTickBounds.priceUpper)}
            </div>
            <div>Tick array holding the active tick: start index / span (88 × tick spacing)</div>
            <div>
              {tickArrayStart(ins.activeTick, ins.tickSpacing)} / {tickArraySpan(ins.tickSpacing)} (covers {tickArrayStart(ins.activeTick, ins.tickSpacing)} … {tickArrayStart(ins.activeTick, ins.tickSpacing) + tickArraySpan(ins.tickSpacing)})
            </div>
            <div>Hypothetical position tick bounds (Orca A/B ticks)</div>
            <div>
              {ins.positionTickBounds.lower} … {ins.positionTickBounds.upper}
            </div>
            <div>Lookback window</div>
            <div>
              {ins.lookback.days}d of {ins.lookback.candle} candles ({ins.lookback.candles} with trades) {ins.lookback.from?.slice(0, 16)} → {ins.lookback.to?.slice(0, 16)}
            </div>
            <div>σ used by the model (robust)</div>
            <div>{pctOrInsufficient(ins.sigmaAnnualized, 2)}</div>
            <div>{md.fee.adaptive ? "Base fee (Whirlpool account feeRate, static component)" : "Fee rate (Whirlpool account feeRate)"} / protocol share</div>
            <div>
              {pct(ins.baseFeeRate, 4)} ({feeBp(ins.baseFeeRate)}) / {num2(ins.protocolFeeRatePct, 1)}%{md.fee.adaptive ? " · adaptive-fee pool (fee_tier_index_seed ≠ tick spacing)" : " · static-fee pool"}
            </div>
            <div>Effective fee f_eff used by the model (LP + protocol)</div>
            <div>
              {pct(ins.feeRate, 4)} ({feeBp(ins.feeRate)}) = {md.fee.multiplier.toFixed(3)}× base
            </div>
            <div>Source of f_eff</div>
            <div>
              {md.fee.sourceLabel}
              {md.fee.windowMin != null && ` (window ${duration(md.fee.windowMin * 60)})`}
              {md.fee.rawMultiplier != null && ` · raw multiplier ${md.fee.rawMultiplier.toFixed(3)}×${md.fee.clamp ? ` clamped to [1, 6] (${md.fee.clamp})` : ""}`}
              {md.fee.note && ` · ${md.fee.note}`}
            </div>
            {md.fee.orca24h != null && (
              <>
                <div>Cross-check: Orca public API 24h fees ÷ volume</div>
                <div>
                  {feeBp(md.fee.orca24h)} ({(md.fee.orca24h / md.fee.baseFeeRate).toFixed(2)}× base)
                </div>
              </>
            )}
            {m.fee.current && (
              <>
                <div>Oracle (adaptive-fee state)</div>
                <div className="small">
                  <code>{m.fee.current.oracle}</code>: control factor {m.fee.current.controlFactor}, tick group {m.fee.current.tickGroupSize}, filter {m.fee.current.filterPeriodSec}s, decay {m.fee.current.decayPeriodSec}s, max accumulator {m.fee.current.maxVolatilityAccumulator.toLocaleString("en-US")}; adaptive fee = ceil(control × (accumulator × group)² ÷ (10^5 × 10^8)) in 1e-6
                </div>
              </>
            )}
            <div>24h volume in {q}, annualized (×365)</div>
            <div>{sci(ins.volumeQuotePerYear)}</div>
          </div>
          <SigmaTable snap={snap} />
          <LiquidityTable snap={snap} />
          <BreakevenAlgebra snap={snap} />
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

      <FeeTierCompare address={snap.address} />
      <Planner snap={snap} lo={lo} hi={hi} setLo={setLo} setHi={setHi} horizon={horizon} setHorizon={setHorizon} onApply={() => load({ lo, hi })} busy={busy} depositText={depositText} setDepositText={setDepositText} deposit={deposit} />
      <StagePanel snap={snap} lo={lo} hi={hi} />
    </>
  );
}

function SigmaTable({ snap }: { snap: Snapshot }) {
  const si = snap.model.sigmaInfo;
  const dq = snap.dataQuality;
  const ins = snap.inspection;
  const refDt = si.referenceSampleSec ? `${(si.referenceSampleSec / 60).toFixed(0)}m` : "n/a";
  return (
    <>
      <h4>
        Volatility estimators <Model>MODEL INPUT</Model>
      </h4>
      <p className="small">
        <b>Estimator:</b> {si.estimator}. Sampling interval {si.sampleSec / 60}m, {si.offsets} offsets (every 5-minute grid shift is used and the {si.offsets} realized variances are pooled as Σr² ÷ Σdt). Returns are formed only between two grid points that both have a candle, divided by the real elapsed time; missing candles are never filled. Window {si.window.from?.slice(0, 16) ?? "n/a"} → {si.window.to?.slice(0, 16) ?? "n/a"} UTC, {si.returns} pooled returns ({si.returnsPerOffset} per offset).
      </p>
      <table>
        <thead>
          <tr>
            <th>σ (annualized)</th>
            <th>Value</th>
            <th>Notes</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              <b>Robust 30m (used)</b>
            </td>
            <td>
              <b>{pctOrInsufficient(si.robust, 1)}</b>
            </td>
            <td className="left">board, planner and yield model all use this value</td>
          </tr>
          <tr>
            <td>Robust 30m without the {dq.metrics.outliers.trimmed} largest |return| (top {DQ.OUTLIER_TRIM_FRACTION * 100}%, outlier check)</td>
            <td className={dq.flags.some((f) => f.key === "sigma-outliers") ? "neg" : ""}>{pctOrInsufficient(dq.metrics.outliers.sigmaTrimmed, 1)}</td>
            <td className="left">
              {dq.metrics.outliers.ratio == null ? "n/a" : `all returns are ${dq.metrics.outliers.ratio >= 0 ? "+" : ""}${(dq.metrics.outliers.ratio * 100).toFixed(1)}% vs this`}; {dq.metrics.outliers.returns} pooled returns, {dq.metrics.outliers.trimmed} dropped (with their elapsed time){dq.metrics.outliers.largest.length ? `; largest |log return|: ${dq.metrics.outliers.largest.map((x) => `${(x.absLogReturn * 100).toFixed(2)}% at ${new Date(x.toSec * 1000).toISOString().slice(5, 16).replace("T", " ")}`).join(", ")} UTC` : ""}. {dq.flags.some((f) => f.key === "sigma-outliers") ? "⚠ flagged: σ is driven by a few extreme returns" : `not flagged (threshold ${DQ.OUTLIER_WARN_RATIO * 100}%)`}. The headline σ is not changed.
            </td>
          </tr>
          <tr>
            <td>Cross-check 60m subsampled</td>
            <td>{pctOrInsufficient(si.robust60m, 1)}</td>
            <td className="left">12 offsets; should be close to the 30m value</td>
          </tr>
          <tr>
            <td>Naive 5m (noisy)</td>
            <td>{pctOrInsufficient(si.naive5m, 1)}</td>
            <td className="left">overstated by microstructure noise; shown for transparency only, never used</td>
          </tr>
          <tr>
            <td>CoinGecko reference series</td>
            <td>{pctOrInsufficient(si.reference, 1)}</td>
            <td className="left">
              {si.referenceReturns} returns at ~{refDt}, {si.referenceWindow.from?.slice(0, 16) ?? "n/a"} → {si.referenceWindow.to?.slice(0, 16) ?? "n/a"} UTC
            </td>
          </tr>
          <tr>
            <td>Robust vs reference</td>
            <td className={si.flagged ? "neg" : ""}>{si.robustVsReferencePct == null ? "n/a" : `${si.robustVsReferencePct >= 0 ? "+" : ""}${si.robustVsReferencePct.toFixed(1)}%`}</td>
            <td className="left">{si.flagged ? "⚠ differs by more than 25%" : "within 25%"}</td>
          </tr>
        </tbody>
      </table>
      <p className="muted small">
        Pool candles: {ins.lookback.candles} five-minute candles with trades. Reference: CoinGecko Global Multi-Venue / Multi-Issuer Reference Price series ({snap.category === "tokenized-stock" ? "/rwas/{id}/market_chart" : "/coins/{id}/market_chart"}, hourly at 7d{snap.quote.symbol === "USDC" ? "" : `, base USD ÷ ${snap.quote.symbol} USD`}).
      </p>
    </>
  );
}

function LiquidityTable({ snap }: { snap: Snapshot }) {
  const l = snap.model.liquidity;
  const pr = l.profile;
  const dir = (x: { ticks: number; pricePct: number; LafterPct: number } | null) => (x ? `${x.ticks} ticks (${x.pricePct.toFixed(2)}% in price): L ${x.LafterPct >= 0 ? "+" : ""}${x.LafterPct.toFixed(1)}%` : "none in the fetched window");
  const candleVol = l.window.volumeQuote;
  return (
    <>
      <h4>
        Effective liquidity (fee side) <Model>MODEL INPUT</Model>
      </h4>
      <p className="small">
        The pool account stores the liquidity at ONE tick (L_now). It changes every time the price crosses an initialized tick, so fee APR computed from it jumps between reads. Instead the tick arrays are read in the same RPC call (same slot as L_now) and L(tick) is rebuilt by walking liquidityNet outward from the current tick (add when crossing up, subtract when crossing down). For each 5-minute candle of the last 24h, the liquidity over the ticks between its low and high is averaged harmonically (fee per unit liquidity is fee × dV ÷ L(p)), and L_eff = Σ volume ÷ Σ (volume ÷ L<sub>candle</sub>), the single L that reproduces the same fee per unit liquidity. Volume inside a candle is assumed spread evenly over its ticks.
      </p>
      <p className="small">
        <b>Assumption:</b> today's liquidity distribution is assumed to equal the distribution that was present over the last 24h.
      </p>
      <div className="kv">
        <div>Status</div>
        <div>{l.status === "ok" ? "ok" : l.reason}</div>
        <div>On-chain read (pool account + tick arrays, one getMultipleAccounts)</div>
        <div>
          slot {l.slot}, {l.asOf.slice(0, 19).replace("T", " ")} UTC
        </div>
        <div>L_now (one tick) / L_eff (24h) / ratio</div>
        <div>
          {sci(l.Lnow)} / {l.status === "ok" ? sci(l.Leff) : "n/a"} / {l.status === "ok" ? l.ratio.toFixed(3) : "n/a"}
        </div>
        <div>Stability flag (|L_eff ÷ L_now − 1| &gt; {(l.threshold * 100).toFixed(0)}%)</div>
        <div className={l.flagged ? "neg" : ""}>{l.status !== "ok" ? "n/a" : l.flagged ? `FLAGGED: one-tick L would ${l.misstatementPct != null && l.misstatementPct >= 0 ? "overstate" : "understate"} fee APR by ${Math.abs(l.misstatementPct ?? 0).toFixed(0)}%` : `stable (one-tick L would be off by ${Math.abs(l.misstatementPct ?? 0).toFixed(0)}%)`}</div>
        <div>Candles with volume (24h) used / total</div>
        <div>
          {l.window.candlesUsed} / {l.window.candles} ({(l.window.volumeUsedShare * 100).toFixed(0)}% of volume)
        </div>
        <div>24h volume: sum of 5m candles / CoinGecko pool h24 (quote units)</div>
        <div>
          {sci(candleVol)} / {sci(l.poolVolume24hQuote)} (the fee side uses the CoinGecko h24 figure; the candles only give L_eff)
        </div>
        <div>Tick arrays fetched / existing / initialized ticks</div>
        <div>
          {pr.arraysRequested} / {pr.arraysExisting} / {pr.initializedTicks}
          {pr.truncated ? " (window capped)" : ""}; uninitialized arrays hold no ticks, L is unchanged across them
        </div>
        <div>Traded tick span (24h) and L range over it</div>
        <div>{pr.spanTicks && pr.spanMinL != null && pr.spanMaxL != null ? `${pr.spanTicks.lo} … ${pr.spanTicks.hi}; L from ${sci(pr.spanMinL)} to ${sci(pr.spanMaxL)}` : "n/a"}</div>
        <div>Next initialized tick above / below the current tick</div>
        <div>
          up {dir(pr.up)}; down {dir(pr.down)}
        </div>
      </div>
    </>
  );
}

function BreakevenAlgebra({ snap }: { snap: Snapshot }) {
  const ins = snap.inspection;
  const md = snap.model;
  const q = snap.quote.symbol;
  const sig2 = ins.sigmaAnnualized * ins.sigmaAnnualized;
  return (
    <>
      <h4>
        Break-even volume algebra <Model />
      </h4>
      <div className="algebra">
        {`fee income per unit liquidity  = lpFee · V / L_eff       (V = quote-token volume per year; L_eff = effective liquidity, see above)
LVR per unit liquidity         = σ² · √P / 4                (does not depend on pool liquidity)
net yield = 0  ⇒  lpFee · V* / L_eff = σ² · √P / 4
              ⇒  V* = σ² · L_eff · √P / (4 · lpFee) = V · (LVR per L) ÷ (fee per L)   (infinitesimal position: range width cancels, both sides are per unit liquidity. A finite deposit adds ell to L_eff: V* = σ² · (L_eff + ell) · √P / (4 · lpFee), which depends on the range through ell)
lpFee = f_eff · (1 − protocol share) = ${num2(ins.feeRate * 100, 4)}% · (1 − ${num2(ins.protocolFeeRatePct, 1)}%) = ${num2(ins.lpFeeRate * 100, 5)}%   (f_eff = ${md.fee.adaptive ? `${md.fee.multiplier.toFixed(3)} × base ${num2(ins.baseFeeRate * 100, 4)}%, ${md.fee.sourceLabel}` : "the base fee; static pool"})
V* = ${num2(sig2, 4)} · ${sci(ins.Lfee_real)} · √${price(ins.P)} / (4 · ${num2(ins.lpFeeRate, 6)}) = ${sci(ins.breakevenVolumeQuotePerYear)} ${q}/yr
V* per day = V* ÷ 365 × ${q} USD ${num2(ins.quoteUsd, 4)} = ${usd(md.breakevenVolumeUsdPerDay)}/day
volume coverage = actual 24h volume ÷ V* = ${usd(snap.measured.volume24hUsd)} ÷ ${usd(md.breakevenVolumeUsdPerDay)} = ${mult(md.yield.volumeCoverage)}  (equals fee APR ÷ LVR drag exactly)
(one-tick L_now = ${sci(ins.Lactive_real)} is NOT used here: with it V* would be ${Number.isFinite(md.liquidity.Leff) ? `${((ins.Lactive_real / md.liquidity.Leff - 1) * 100).toFixed(0)}% ${ins.Lactive_real >= md.liquidity.Leff ? "higher" : "lower"}` : "n/a"} and would change with every tick crossing)`}
      </div>
    </>
  );
}

function FeeCheckCard({ snap }: { snap: Snapshot }) {
  const c = snap.feeCheck;
  const fee = snap.model.fee;
  const q = snap.quote.symbol;
  const w = c.window;
  const iso = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  return (
    <section className="card feecheck" style={{ marginTop: 16 }} data-testid="fee-check">
      <h3>Fee check: measured on-chain vs modeled</h3>
      <p className="muted small">
        The Whirlpool account's <code>fee_growth_global_a/b</code> is the exact fee per unit of liquidity the pool has paid in-range LPs (net of the protocol share). Its change over a window, converted to {q}, is compared with what the model predicts for the same window: base LP fee × the window's 5-minute volume ÷ L_eff. A ratio near 1 on a static pool means the effective-liquidity reconstruction reproduces the chain; on an adaptive-fee pool the ratio is also the fee multiplier over the base fee.
      </p>
      {c.status === "unavailable" && (
        <div className="warn small">
          Not available yet: {c.reason}. Stored samples: {c.samplesStored}. The sampler reads every curated pool once a minute; the check needs at least 10 minutes of samples to compute and 6 hours to drive the effective fee.
        </div>
      )}
      {c.status === "short" && w && (
        <div className="warn small" data-testid="fee-check-short">
          ⚑ {c.reason}. The numbers below are computed from the real samples but over too short a window to be reliable (volume and fees are lumpy), so they do not drive the model. {fee.adaptive ? `The model's fee uses the fallback: ${fee.sourceLabel}.` : "The static pool keeps its base fee."}
        </div>
      )}
      {c.status === "ok" && c.reason && <div className="warn small">{c.reason}</div>}
      {w && (
        <>
          <div className="cols">
            <div className="measured card" style={{ margin: 0 }}>
              <h4>
                <Measured /> Realized by the chain
              </h4>
              <div className="kv">
                <div>Window start → end</div>
                <div>
                  {iso(w.fromSec)} → {iso(w.toSec)}
                </div>
                <div>Window length</div>
                <div>{duration(w.lengthSec)}</div>
                <div>Samples in window / stored (max gap)</div>
                <div>
                  {w.samples} / {c.samplesStored} ({duration(w.maxGapSec)})
                </div>
                <div>Fee per unit L over the window ({q})</div>
                <div>{c.realized ? sci(c.realized.quotePerL) : "n/a"}</div>
                <div>Annualized (×365 d ÷ window)</div>
                <div>{c.realized ? sci(c.realized.quotePerLPerYear) : "n/a"}</div>
                <div>As fee APR of the hypothetical range (in range)</div>
                <div>{pct(c.realizedAprInRange)}</div>
              </div>
            </div>
            <div className="model card" style={{ margin: 0 }}>
              <h4>
                <Model /> Modeled for the same window
              </h4>
              <div className="kv">
                <div>Base LP fee (base fee × (1 − protocol share))</div>
                <div>{c.modeled ? pct(c.modeled.lpFeeBase, 4) : "n/a"}</div>
                <div>Volume in the window ({q}, {c.modeled?.candles ?? 0} five-minute candles)</div>
                <div>{c.modeled ? sci(c.modeled.volumeQuote) : "n/a"}</div>
                <div>L_eff (24h effective liquidity)</div>
                <div>{c.modeled ? sci(c.modeled.Leff) : "n/a"}</div>
                <div>Fee per unit L over the window ({q})</div>
                <div>{c.modeled ? sci(c.modeled.quotePerL) : "n/a"}</div>
                <div>Annualized</div>
                <div>{c.modeled ? sci(c.modeled.quotePerLPerYear) : "n/a"}</div>
                <div>As fee APR of the hypothetical range (in range)</div>
                <div>{pct(c.modeledAprInRange)}</div>
              </div>
            </div>
          </div>
          <p style={{ marginTop: 12 }} title={feeCheckTip(c)}>
            <b>Ratio, measured ÷ modeled: </b>
            <span className="big" style={{ fontSize: 22 }}>{c.ratio != null ? `${c.ratio.toFixed(2)}×` : "n/a"}</span>{" "}
            <span className="muted small">
              {c.sufficient ? `over ${duration(w.lengthSec)}` : `over ${duration(w.lengthSec)}: window too short (< ${c.minWindowMin / 60} h), informational`}
              {fee.adaptive && c.sufficient && c.ratio != null ? ` → effective fee = ${c.ratio.toFixed(2)} × base${fee.clamp ? ` (clamped to ${fee.multiplier.toFixed(2)}×)` : ""}` : ""}
            </span>
          </p>
        </>
      )}
      {fee.adaptive && fee.orca24h != null && (
        <p className="muted small">
          Independent cross-check, Orca public API 24h fees ÷ volume: {feeBp(fee.orca24h)} = {(fee.orca24h / fee.baseFeeRate).toFixed(2)}× the base fee.
        </p>
      )}
    </section>
  );
}

function DowntimeCard({ snap }: { snap: Snapshot }) {
  const d = snap.model.downtime;
  const r = d.replay;
  return (
    <section className="card model" style={{ marginTop: 16 }}>
      <h3>
        <Model /> Out-of-range time over the {d.horizonDays}-day horizon
      </h3>
      <div className="sidebyside">
        <div className="stat">
          <div className="muted small">simulated (constant σ = {pctOrInsufficient(d.sigmaUsed, 0)}, GBM Monte Carlo, 600 paths)</div>
          <div className="big">{pct(d.simulatedOutOfRange, 1)}</div>
        </div>
        <div className="stat">
          <div className="muted small">replayed (actual history, {r ? `n = ${r.windows} windows, ${r.nonOverlapping} non-overlapping` : "n/a"})</div>
          {r && r.sufficient ? (
            <>
              <div className="big">{pct(r.outOfRangeFraction, 1)}</div>
              <div className="muted small">
                bounds {pct(r.lowerBound, 1)} – {pct(r.upperBound, 1)} · range edge touched (candle high/low) in {pct(r.breachRate, 0)} of windows
              </div>
            </>
          ) : (
            <>
              <div className="big">insufficient history</div>
              <div className="muted small">{r?.reason ?? "no hourly history available"}</div>
            </>
          )}
        </div>
      </div>
      {r && r.sufficient && d.replaySigma !== null && d.simulatedAtReplaySigma !== null && (
        <div className="note small">
          Why they can differ: the simulation uses today's robust σ ({pctOrInsufficient(d.sigmaUsed, 0)}); the replay covers {num2(r.lookbackDays, 0)} days whose realized σ was {pctOrInsufficient(d.replaySigma, 0)}. Simulating at that σ gives {pct(d.simulatedAtReplaySigma, 1)} out of range, versus {pct(r.outOfRangeFraction, 1)} replayed.
        </div>
      )}
      <p className="muted small">
        Same range (relative to the entry price) and same horizon in both. Replay uses {r ? num2(r.lookbackDays, 0) : "up to 90"} days of 1h pool candles, starts a window every hour, and detects a breach from each candle's high and low (not just the close); time out of range assumes the price occupies a candle's low–high span uniformly, with rigorous lower/upper bounds shown. It needs at least 10 non-overlapping windows. Hours without swaps are carried flat at the previous close. Simulated and replayed values differ when real prices have fat tails or volatility clustering that a constant σ cannot produce.
      </p>
    </section>
  );
}

const fmtN = (x: number) => (Number.isFinite(x) ? x.toLocaleString("en-US") : "n/a");

function RegimeCard({ snap }: { snap: Snapshot }) {
  const ry = snap.model.regimeYield;
  const div = snap.measured.divergenceByRegime;
  const divNames: Record<string, string> = { "us-market-hours": "US market hours", "off-hours": "Weekday off-hours", weekend: "Weekend" };
  const row = (r: RegimeYieldRow) => (
    <tr key={r.key} className={r.sub ? "subrow" : ""}>
      <td>{r.label}</td>
      <td>{pct(r.timeShare, 0)}</td>
      {r.status === "ok" ? (
        <>
          <td>
            {pct(r.sigma, 0)} <span className="muted small">({r.returnsPerOffset}/off.)</span>
          </td>
          <td>
            {usd(r.volumeUsdPerDay)} <span className="muted small">({fmtN(r.volumeCandles)} candles)</span>
          </td>
          <td title={r.lSource === "one-tick" ? `One-tick L used for this row: ${r.lNote ?? ""}` : `Effective L for this regime: ${sci(r.Lfee)}`}>
            {pct(r.feeApr)}
            {r.lSource === "one-tick" && <span className="warnmark"> †</span>}
          </td>
          <td>{pct(r.lvrDrag)}</td>
          <td className={cls(r.netApr)}>{pct(r.netApr)}</td>
        </>
      ) : (
        <td colSpan={5} className="muted">
          insufficient data: {r.reason}
        </td>
      )}
    </tr>
  );
  const mo = ry?.marketVsOff;
  return (
    <section className="card model" style={{ marginTop: 16 }}>
      <h3>
        <Model /> Net yield by regime: US market hours vs off-hours + weekend ({ry ? num2(ry.window.days, 1) : snap.inspection.lookback.days}d)
      </h3>
      {ry ? (
        <>
          <div className="tablewrap">
          <table>
            <thead>
              <tr>
                <th>Regime (America/New_York, DST-aware)</th>
                <th>Time share</th>
                <th>σ robust (returns/offset)</th>
                <th>Volume / day (5m candles with trades)</th>
                <th>Fee APR</th>
                <th>LVR drag</th>
                <th>Net APR</th>
              </tr>
            </thead>
            <tbody>{ry.rows.map(row)}</tbody>
          </table>
          </div>
          {ry.note && (
            <div className="note small" data-testid="regime-transition-note">
              {ry.note}
            </div>
          )}
          {(() => {
            const allRow = ry.rows.find((r) => r.key === "all" && r.status === "ok");
            const head = snap.model.yield.netApr;
            if (!allRow || !Number.isFinite(head) || !Number.isFinite(allRow.netApr) || Math.sign(head) === Math.sign(allRow.netApr)) return null;
            return (
              <div className="warn small" data-testid="regime-sign-notice">
                <b>Headline and table disagree in sign.</b> The headline net yield ({pct(head)}) uses the latest 24h volume ({usd(snap.measured.volume24hUsd)}). The "All hours" row ({pct(allRow.netApr)}) uses the {ry.window.days.toFixed(0)}-day average volume ({usd(allRow.volumeUsdPerDay)} per day). This pool sits near break-even (volume coverage {mult(snap.model.yield.volumeCoverage)}), so the sign depends on which volume window you assume. Treat the sign as undetermined, not as a signal.
              </div>
            );
          })()}
          {ry.fee && (
            <div className="note small">
              Fee in every row: {feeBp(ry.fee.effectiveFeeRate)}
              {ry.fee.adaptive ? ` = effective fee of this adaptive-fee pool (base ${feeBp(ry.fee.baseFeeRate)}; ${ry.fee.sourceLabel}${ry.fee.lowerBound ? ": lower bound" : ""})` : " (static pool, base fee)"}. The effective fee is estimated over the trailing day, so one value is applied to all regimes; adaptive fees are higher in volatile periods, so off-hours rows may be slightly overstated and market-hours rows slightly understated.
            </div>
          )}
          {mo ? (
            <div className="note small">
              Net APR in market hours differs from off-hours + weekend by <b className={cls(mo.deltaNetAprPp)}>{mo.deltaNetAprPp >= 0 ? "+" : ""}{mo.deltaNetAprPp.toFixed(1)} percentage points</b> (σ {mo.deltaSigmaPct >= 0 ? "+" : ""}{mo.deltaSigmaPct.toFixed(0)}%, volume per day {Number.isFinite(mo.deltaVolumePct) ? `${mo.deltaVolumePct >= 0 ? "+" : ""}${mo.deltaVolumePct.toFixed(0)}%` : "n/a"}). Same range and fee tier in every row, each row with its own effective L; only σ and volume are taken from each regime's own data.
            </div>
          ) : (
            <div className="note small">Insufficient data to compare market hours with off-hours + weekend (see the rows above for the sample counts).</div>
          )}
        </>
      ) : (
        <p className="muted">insufficient data: no candles in the lookback window.</p>
      )}
      {div && (
        <table style={{ marginTop: 12 }}>
          <thead>
            <tr>
              <th>
                Divergence by regime <Measured />
              </th>
              <th>Mean |divergence|</th>
              <th>p95 |divergence|</th>
              <th>Samples (5m candles vs nearest hourly reference point)</th>
            </tr>
          </thead>
          <tbody>
            {Object.keys(divNames).map((k) => {
              const d = div[k];
              const ok = d && d.n >= 12;
              return (
                <tr key={k}>
                  <td>{divNames[k]}</td>
                  <td>{ok ? `${num2(d.meanAbsBps, 1)} bps` : "n/a"}</td>
                  <td>{ok ? `${num2(d.p95AbsBps, 1)} bps` : "n/a"}</td>
                  <td>{d?.n ?? 0}{ok ? "" : " (need ≥ 12)"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p className="muted small">
        Regimes come from timestamps only; exchange holidays are not modeled and fall into the weekday regimes. Volume is quote-token volume from the pool's 5m OHLCV (currency=token) divided by the calendar time of the regime. The headline net yield elsewhere uses 24h volume; here every row uses the {ry ? num2(ry.window.days, 1) : 7}-day average, including the "All hours" row, so rows are comparable. Rates are annualized while in range during that regime. Fee APR in each row uses that regime's own effective liquidity (volume-weighted harmonic mean of the on-chain liquidity profile over the ticks its candles traversed), under the assumption that today's liquidity distribution equals the one over the window; † = too few candles in that regime, so the one-tick L was used instead (less reliable). The "All hours" row can differ from the headline, which uses the 24h volume and the 24h effective L.
      </p>
    </section>
  );
}

function SizeTable({ snap, deposit }: { snap: Snapshot; deposit: number }) {
  const rows = sizeTable(snap);
  const md = snap.model;
  return (
    <div className="sizetable tablewrap" data-testid="size-table" style={{ marginTop: 12 }}>
      <div className="muted small" style={{ marginBottom: 4 }}>
        Net yield by deposit size, same range ({price(md.range.lo)} – {price(md.range.hi)}), same σ, volume and L_eff. Fee share = ell ÷ (L_eff + ell).
      </div>
      <table>
        <thead>
          <tr>
            <th>Deposit</th>
            {rows.map((r) => (
              <th key={r.depositUsd}>{usd(r.depositUsd)}</th>
            ))}
            <th title="An infinitesimal position: the pool's L_eff is not diluted.">→ 0</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Fee share</td>
            {rows.map((r) => (
              <td key={r.depositUsd}>{pct(r.feeShare, 2)}</td>
            ))}
            <td>0%</td>
          </tr>
          <tr>
            <td>Dilution (fee APR ÷ infinitesimal)</td>
            {rows.map((r) => (
              <td key={r.depositUsd}>×{Number.isFinite(r.dilution) ? r.dilution.toFixed(2) : "n/a"}</td>
            ))}
            <td>×1.00</td>
          </tr>
          <tr>
            <td>Fee APR</td>
            {rows.map((r) => (
              <td key={r.depositUsd}>{pct(r.feeApr)}</td>
            ))}
            <td>{pct(md.yield.feeApr)}</td>
          </tr>
          <tr>
            <td>
              <b>Net yield</b>
            </td>
            {rows.map((r) => (
              <td key={r.depositUsd} className={cls(r.netApr)} title={r.tvlNote ?? undefined}>
                <b>{pct(r.netApr)}</b>
                {r.tvlFlag && <span className="dilflag"> ⚑</span>}
              </td>
            ))}
            <td className={cls(md.yield.netApr)}>
              <b>{pct(md.yield.netApr)}</b>
            </td>
          </tr>
        </tbody>
      </table>
      <div className="muted small" style={{ marginTop: 4 }}>
        ⚑ = deposit above 10% of the pool's TVL ({usd(snap.measured.tvlUsd)}): fees diluted. LVR drag is {pct(md.yield.lvrDrag)} at every size. Selected size {usd(deposit)} is set in the planner card below.
      </div>
    </div>
  );
}

function DataQualityCard({ snap }: { snap: Snapshot }) {
  const dq = snap.dataQuality;
  const m = dq.metrics;
  const o = m.outliers;
  const min = (s: number) => `${s / 60} min`;
  const rows: { key: string; name: string; value: string; rule: string }[] = [
    { key: "stale-candles", name: "Candle freshness", value: m.newestCandleAgeSec == null ? "no candles" : m.newestCandleAgeSec === 0 ? "newest 5m candle is the current (still forming) interval" : `newest 5m candle closed ${duration(m.newestCandleAgeSec)} ago`, rule: `warn > ${min(DQ.STALE_WARN_SEC)}, bad > ${DQ.STALE_BAD_SEC / 3600} h` },
    { key: "price-gap", name: "Price gap: CoinGecko pool price vs on-chain price", value: m.priceGapBps == null ? "n/a" : `${m.priceGapBps.toFixed(1)} bps`, rule: `warn > ${DQ.PRICE_GAP_WARN_BPS} bps, bad > ${DQ.PRICE_GAP_BAD_BPS} bps` },
    { key: "volume-mismatch", name: "Volume consistency: CoinGecko h24 vs sum of the 5m candles (24h)", value: m.candleVolumeUsd24h == null ? "n/a" : `${usd(m.coingeckoVolumeUsd24h)} vs ${usd(m.candleVolumeUsd24h)} (${m.candlesIn24h} candles): ${m.volumeMismatch == null ? "n/a" : `${(m.volumeMismatch * 100).toFixed(1)}% apart`}`, rule: `warn > ${DQ.VOLUME_MISMATCH_WARN * 100}%, bad > ${DQ.VOLUME_MISMATCH_BAD * 100}%` },
    { key: "turnover", name: "Turnover: 24h volume ÷ TVL", value: m.turnover == null ? "n/a" : `${m.turnover.toFixed(2)}×`, rule: `warn > ${DQ.TURNOVER_WARN}×, bad > ${DQ.TURNOVER_BAD}×` },
    { key: "low-tvl", name: "TVL floor", value: usd(m.tvlUsd), rule: `warn < ${usd(DQ.LOW_TVL_WARN_USD)}` },
    { key: "sigma-outliers", name: "σ without the largest 0.1% of 30m returns", value: `${pctOrInsufficient(o.sigmaFull, 1)} (all) vs ${pctOrInsufficient(o.sigmaTrimmed, 1)} (without ${o.trimmed} of ${o.returns})${o.ratio == null ? "" : `: ${o.ratio >= 0 ? "+" : ""}${(o.ratio * 100).toFixed(1)}%`}`, rule: `warn > ${DQ.OUTLIER_WARN_RATIO * 100}%, bad > ${DQ.OUTLIER_BAD_RATIO * 100}%` },
    { key: "coverage", name: "Coverage: 5m intervals of the last 24h with a candle", value: `${(m.coverage24h * 100).toFixed(0)}% (${Math.round(m.coverage24h * DQ.INTERVALS_24H)} of ${DQ.INTERVALS_24H})`, rule: `warn < ${DQ.COVERAGE_WARN * 100}%` },
  ];
  const status = (key: string) => dq.flags.find((f) => f.key === key);
  return (
    <section className="card measured dqcard" style={{ marginTop: 16 }} data-testid="data-quality">
      <h3>
        <Measured /> Data quality {dq.worst === "ok" ? <span className="pos small">all checks passed</span> : <DataQualityBadges dq={dq} />}
      </h3>
      <p className="muted small">
        Checks on the inputs behind this page, computed from the same read as the numbers above (as of {new Date(dq.asOf).toLocaleTimeString()}). Nothing is hidden or changed: a flag tells you how far to trust the row. On the board, pools with a "bad" flag are ranked below clean pools when sorting by net yield.
      </p>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Check</th>
              <th>Status</th>
              <th className="left">Value</th>
              <th className="left">Rule</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const f = status(r.key);
              return (
                <tr key={r.key} title={f?.reason}>
                  <td>{r.name}</td>
                  <td className={f ? (f.severity === "bad" ? "neg" : "") : "pos"}>{f ? (f.severity === "bad" ? "BAD" : "warn") : "ok"}</td>
                  <td className="left">{r.value}</td>
                  <td className="left muted">{r.rule}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {dq.flags.map((f) => (
        <div key={f.key} className={f.severity === "bad" ? "err small" : "warn small"}>
          <b>{f.severity === "bad" ? "BAD" : "warn"} · {f.label}:</b> {f.reason}
        </div>
      ))}
    </section>
  );
}

function Planner(props: { snap: Snapshot; lo: string; hi: string; setLo: (s: string) => void; setHi: (s: string) => void; horizon: string; setHorizon: (s: string) => void; onApply: () => void; busy: boolean; depositText: string; setDepositText: (s: string) => void; deposit: number }) {
  const { snap, lo, hi, deposit } = props;
  const stmt = sizeAwareStatement(snap, deposit);
  const depositBad = !(Number(props.depositText) >= DEPOSIT_MIN_USD && Number(props.depositText) <= DEPOSIT_MAX_USD);
  const inPresets = (SIZE_OPTIONS as readonly number[]).includes(Number(props.depositText));
  const [ranDeposit, setRanDeposit] = useState<number | null>(null);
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
      const r = await fetch("/api/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: snap.address, lo: Number(lo), hi: Number(hi), horizonDays: Number(props.horizon), depositUsd: deposit }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? r.statusText);
      setRows(j.rows);
      setRanDeposit(j.depositUsd ?? null);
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
        <label title="Deposit used for the fee share ell ÷ (L_eff + ell): the net yield in the card above, the size-aware statement below and the stress table all use it.">
          Deposit size (USD)
          <span style={{ display: "flex", gap: 6 }}>
            <select value={inPresets ? props.depositText : "custom"} onChange={(e) => e.target.value !== "custom" && props.setDepositText(e.target.value)} aria-label="Deposit size preset" data-testid="planner-size-select">
              {SIZE_OPTIONS.map((d) => (
                <option key={d} value={d}>
                  ${d / 1000}K
                </option>
              ))}
              <option value="custom">custom</option>
            </select>
            <input value={props.depositText} onChange={(e) => props.setDepositText(e.target.value)} inputMode="decimal" style={{ width: 110 }} aria-label="Custom deposit in USD" data-testid="planner-size-input" />
          </span>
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
      {depositBad && <div className="warn small">Deposit must be between {usd(DEPOSIT_MIN_USD)} and {usd(DEPOSIT_MAX_USD)}; using {usd(deposit)} until it is.</div>}
      {err && <div className="err">{err}</div>}
      {rows && (
        <div className="muted small" style={{ marginTop: 10 }}>
          Stress scenarios for a {ranDeposit != null ? usd(ranDeposit) : "?"} deposit (fee share ell ÷ (L_eff + ell), ell fixed at the entry price). Click "Run stress scenarios" again after changing the size.
        </div>
      )}
      {rows && (
        <table style={{ marginTop: 6 }}>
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
              <th>Out-of-range time (simulated)</th>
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
      <div className="note small" data-testid="size-statement">
        <div>{stmt.headline}</div>
        <div style={{ marginTop: 4 }}>{stmt.widths}</div>
        <div style={{ marginTop: 4 }}>{stmt.why}</div>
        <div className="muted" style={{ marginTop: 4 }}>
          Computed for the range of the card above ({price(snap.model.range.lo)} – {price(snap.model.range.hi)}; press "Recompute card" after editing the range); the three widths are unsnapped ±% ranges around the current price. What changes the sign for any size: the pool and fee tier, volume, σ and the regime.
        </div>
      </div>
      <p className="muted small">Out of range the position holds 100% of one asset and earns 0 fees and 0 LVR. The planner horizon ({props.horizon}d) feeds both the simulated and the replayed out-of-range figures above. All figures are model estimates under the assumptions in the Formula &amp; Inputs drawer.</p>
    </section>
  );
}
