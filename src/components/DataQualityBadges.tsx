import type { DataQuality } from "@/lib/dataQuality";

/** Small hover badges, one per data-quality flag (title = the one-line reason with the numbers). Renders nothing for a clean pool. */
export default function DataQualityBadges({ dq }: { dq: DataQuality | undefined | null }) {
  if (!dq || dq.flags.length === 0) return null;
  return (
    <span className="dqbadges" data-testid="dq-badges">
      {dq.flags.map((f) => (
        <span key={f.key} className={`dqbadge ${f.severity}`} title={`${f.severity.toUpperCase()}: ${f.reason}`}>
          {f.label}
        </span>
      ))}
    </span>
  );
}
