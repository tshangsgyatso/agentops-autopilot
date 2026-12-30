import { modelReasoningView, truncateText } from "@/lib/modelReasoning";
import type { RunSnapshot } from "@/lib/types";

export function ModelReasoningPanel({ run }: { run: RunSnapshot | null }) {
  const view = run ? modelReasoningView(run) : null;
  if (!view) return null;
  const blocked = view.rows.filter((row) => row.status === "blocked");
  return (
    <section data-testid="model-reasoning" className="panel p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold">Model reasoning</h2>
        <p className="text-sm text-[#cbd5e1]">
          {view.model} · {view.used || view.latencyMs > 0 ? `${view.latencyMs} ms` : "no model call"} · {view.engineLabel}
        </p>
      </div>
      {!view.used && (
        <p className="mt-2 text-sm leading-6 text-[#f8fafc]">
          The model was not used: {view.fallbackReason || view.engineLabel}.
        </p>
      )}
      {view.rawExcerpt && !view.used && (
        <p className="mt-1 text-sm leading-6 text-[#cbd5e1]" title={view.rawExcerpt}>
          Model response excerpt: {truncateText(view.rawExcerpt, 240)}
        </p>
      )}
      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <div data-testid="model-proposed" className="rounded border border-[#334155] p-2">
          <h3 className="text-sm font-semibold">Model proposed</h3>
          {view.proposedHypotheses.length === 0 && view.proposedPlan.length === 0 && (
            <p className="mt-2 text-sm leading-6 text-[#cbd5e1]">The model returned no schema-readable hypotheses or plan.</p>
          )}
          {view.proposedHypotheses.map((item) => (
            <p key={`${item.id}-${item.title}`} className="mt-2 text-sm leading-6" title={item.rationale || undefined}>
              <span className="font-medium">{item.title || item.id}</span>
              <span className="ml-2 font-mono text-[#cbd5e1]">{item.confidence == null ? "confidence not returned" : `${Math.round(item.confidence * 1000) / 10}%`}</span>
              {item.rationale ? <span className="mt-0.5 block text-[#e2e8f0]">{truncateText(item.rationale)}</span> : null}
            </p>
          ))}
          {view.proposedPlan.map((item) => (
            <p key={`${item.action}-${item.target}`} className="mt-2 text-sm leading-6" title={item.rationale || undefined}>
              <span className="font-mono">{item.action} → {item.target}</span>
              {item.rationale ? <span className="mt-0.5 block text-[#e2e8f0]">{truncateText(item.rationale)}</span> : null}
            </p>
          ))}
        </div>
        <div data-testid="model-validated" className="rounded border border-[#334155] p-2">
          <h3 className="text-sm font-semibold">After validation / Safety Critic</h3>
          {!view.used && <p className="mt-2 text-sm leading-6 text-[#cbd5e1]">The Built-in Engine continued without model output.</p>}
          {view.rows.filter((row) => row.status !== "blocked").map((row) => (
            <p key={row.subject} className="mt-2 text-sm leading-6">
              <span className="chip">{row.status}</span>
              <span className="ml-2 font-medium">{row.subject}</span>
              <span className="mt-0.5 block text-[#e2e8f0]">{truncateText(row.detail, 220)}</span>
            </p>
          ))}
          {view.used && view.rows.every((row) => row.status === "blocked") && (
            <p className="mt-2 text-sm leading-6 text-[#cbd5e1]">No model hypothesis or step was kept unchanged.</p>
          )}
        </div>
      </div>
      <div data-testid="model-blocked" className="mt-3 rounded border border-[#334155] p-2">
        <h3 className="text-sm font-semibold">Blocked or removed</h3>
        {blocked.length === 0 && <p className="mt-2 text-sm leading-6 text-[#cbd5e1]">{view.used ? "Nothing from the model proposal was blocked." : "No model proposal was available to block."}</p>}
        {blocked.map((row) => (
          <p key={row.subject} className="mt-2 text-sm leading-6">
            <span className="font-medium">{row.subject}</span>
            {row.policy ? <span className="ml-2 font-mono text-[#f59e0b]">{row.policy}</span> : null}
            <span className="mt-0.5 block text-[#e2e8f0]">{truncateText(row.detail, 220)} {truncateText(row.validated, 160)}</span>
          </p>
        ))}
      </div>
    </section>
  );
}
