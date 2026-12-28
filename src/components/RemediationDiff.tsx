import type { DiffPreview, HazardReview } from "@/lib/types";

export function RemediationDiff({ diff, hazard }: { diff?: DiffPreview; hazard?: HazardReview }) {
  if (!diff && !hazard) return null;
  return (
    <section className="panel p-4">
      <h2 className="mb-2 text-sm font-semibold">Remediation diff and rollback</h2>
      {hazard && (
        <p className="mb-2 text-xs text-[#f59e0b]">
          {hazard.summary} Verdict: {hazard.verdict}. {hazard.predictedImpact}
        </p>
      )}
      {diff && (
        <>
          <pre className="overflow-auto rounded border border-[#334155] bg-[#0b1220] p-3 font-mono text-[11px] leading-5">
            {diff.unified.split("\n").map((line, index) => (
              <div key={`${line}-${index}`} className={line.startsWith("+") ? "text-[#34d399]" : line.startsWith("-") ? "text-[#f87171]" : "text-[#94a3b8]"}>
                {line}
              </div>
            ))}
          </pre>
          <p className="mt-2 font-mono text-[11px] text-[#94a3b8]">Rollback: {diff.rollbackCommand}</p>
        </>
      )}
    </section>
  );
}
