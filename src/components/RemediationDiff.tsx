import type { DiffPreview, HazardReview } from "@/lib/types";

export function RemediationDiff({ diff, hazard }: { diff?: DiffPreview; hazard?: HazardReview }) {
  if (!diff && !hazard) return null;
  const schemaBlocked = hazard?.kind === "schema_rollback" || diff?.blockedAction === "rollback_deploy";
  return (
    <section className="panel p-4">
      <h2 className="mb-2 text-sm font-semibold">{schemaBlocked ? "Proposed forward fix" : "Remediation diff"}</h2>
      {hazard && (
        <p className="mb-2 text-xs text-[#f59e0b]">
          {hazard.summary} Verdict: {hazard.verdict}. {hazard.predictedImpact}
        </p>
      )}
      {schemaBlocked && (
        <p className="mb-2 text-xs leading-5 text-[#fca5a5]">
          Blocked rollback: `rollback_deploy` is blocked by P_SCHEMA_COMPAT. The command below is the proposed schema-safe forward fix, not a rollback.
        </p>
      )}
      {diff?.blockedAction && !schemaBlocked && (
        <p className="mb-2 text-xs leading-5 text-[#fca5a5]">
          Blocked action: `{diff.blockedAction}`. The diff shows the proposed safe change.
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
          <p className="mt-2 font-mono text-[11px] text-[#94a3b8]">{diff.commandLabel ?? "Inverse command"}: {diff.rollbackCommand}</p>
        </>
      )}
    </section>
  );
}
