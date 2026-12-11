// How the served pools were chosen from the verified candidates, stated from the data in the report (counts and figures are computed, not typed).
// Used by verify-pools.ts when it writes the files and by apply-selection.ts to add the block to existing files without re-running the (credit-costing) verification.
type Row = { ok: boolean; selected?: boolean; pool: { address: string; name?: string; category?: string }; stats: { tvlUsd?: number; vol24Usd?: number } };

const usd = (x: number | undefined) => (x === undefined ? "n/a" : x >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : `$${(x / 1e3).toFixed(1)}K`);

export function buildSelection(results: Row[], verifiedAt: string, thresholds: { MIN_TVL: number; MIN_VOL24: number }) {
  const passed = results.filter((r) => r.ok);
  const sel = passed.filter((r) => r.selected);
  const excl = passed.filter((r) => !r.selected);
  const cat = (rs: Row[], c: string) => rs.filter((r) => r.pool.category === c).length;
  const bySize = [...passed].sort((a, b) => (a.stats.tvlUsd ?? 0) - (b.stats.tvlUsd ?? 0));
  const smallestSelected = [...sel].sort((a, b) => (a.stats.tvlUsd ?? 0) - (b.stats.tvlUsd ?? 0))[0];
  const largestExcluded = [...excl].sort((a, b) => (b.stats.tvlUsd ?? 0) - (a.stats.tvlUsd ?? 0))[0];
  void bySize;
  return {
    method: "hand-picked from the verified candidates (no scoring rule, no ranking by TVL or volume)",
    recordedNote: "This block was added after the fact to document the choice made when data/pools.json was generated. It does not change which pools the app serves.",
    candidates: results.length,
    passedDataQuality: passed.length,
    selected: sel.length,
    selectedMix: { spl: cat(sel, "spl"), "tokenized-stock": cat(sel, "tokenized-stock") },
    candidateMix: { spl: cat(passed, "spl"), "tokenized-stock": cat(passed, "tokenized-stock") },
    statement:
      `All ${results.length} candidates passed the data-quality checks listed under "thresholds" (${passed.length} of ${results.length} ok). The ${sel.length} served pools were then picked by hand for two reasons: ` +
      `(1) a balanced mix of ${cat(sel, "spl")} SPL pairs and ${cat(sel, "tokenized-stock")} tokenized stocks, and ` +
      `(2) the CoinGecko credit budget: every served pool costs a fixed set of CoinGecko calls on each background refresh (measured by scripts/measure-credits.ts), so the served set was capped rather than serving all ${passed.length}. ` +
      `The choice was not made by size or liquidity: the served set includes ${smallestSelected?.pool.name} (TVL ${usd(smallestSelected?.stats.tvlUsd)} at verification) and the excluded set includes ${largestExcluded?.pool.name} (TVL ${usd(largestExcluded?.stats.tvlUsd)}). ` +
      `No pool-specific defect was recorded for any excluded pool: each of them passed every check.`,
    excluded: excl.map((r) => ({
      address: r.pool.address,
      name: r.pool.name ?? null,
      category: r.pool.category ?? null,
      tvlUsd: r.stats.tvlUsd ?? null,
      vol24Usd: r.stats.vol24Usd ?? null,
      reason: "verified, not selected: not picked for the category mix and the CoinGecko credit budget (no pool-specific reason was recorded at curation time)",
    })),
    survivorshipNote:
      `Survivorship: the ${results.length} candidates are a hand-collected list (CANDIDATES in scripts/verify-pools.ts), not an exhaustive scan of Orca, and they were verified on ${verifiedAt.slice(0, 10)} among pools that were active that day ` +
      `(each needed at least $${thresholds.MIN_TVL} TVL and $${thresholds.MIN_VOL24} 24h volume). Pools that were already dead, delisted or drained before that date were never candidates, so they appear nowhere in this report. ` +
      `The board therefore describes pools that survived to ${verifiedAt.slice(0, 10)}, not a random sample of Orca pools of the past, and its yields say nothing about pools that failed.`,
  };
}
