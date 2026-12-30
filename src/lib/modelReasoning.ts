import type { ModelProposalHypothesis, ModelProposalStep, ModelReasoningRecord, RunSnapshot } from "@/lib/types";

export interface ModelComparisonRow {
  status: "accepted" | "adjusted" | "blocked";
  subject: string;
  proposed: string;
  validated: string;
  detail: string;
  policy?: string;
}

export interface ModelReasoningView {
  model: string;
  latencyMs: number;
  engineLabel: string;
  used: boolean;
  fallbackReason?: string;
  rawExcerpt?: string;
  proposedHypotheses: ModelProposalHypothesis[];
  proposedPlan: ModelProposalStep[];
  rows: ModelComparisonRow[];
}

export function modelReasoningView(run: RunSnapshot): ModelReasoningView | null {
  const record = run.modelReasoning;
  if (!record) return null;
  return {
    model: record.model,
    latencyMs: record.latencyMs,
    engineLabel: record.engineLabel,
    used: record.used,
    fallbackReason: record.used ? undefined : record.fallbackReason,
    rawExcerpt: record.rawExcerpt,
    proposedHypotheses: record.proposedHypotheses,
    proposedPlan: record.proposedPlan,
    rows: record.used ? compareModelOutput(record, run) : [],
  };
}

function compareModelOutput(record: ModelReasoningRecord, run: RunSnapshot): ModelComparisonRow[] {
  const rows: ModelComparisonRow[] = [];
  for (const proposed of record.proposedHypotheses) {
    const validated = run.hypotheses.find((item) => item.id === proposed.id);
    if (!validated) {
      rows.push({
        status: "blocked",
        subject: proposed.title || proposed.id,
        proposed: hypothesisText(proposed),
        validated: "Not kept after validation",
        detail: "The model hypothesis is not in the validated set.",
      });
      continue;
    }
    const changes: string[] = [];
    if (proposed.confidence != null && proposed.confidence !== validated.confidence) {
      changes.push(`confidence ${formatConfidence(proposed.confidence)} → ${formatConfidence(validated.confidence)}`);
    }
    if (proposed.title !== validated.title) changes.push("title changed by schema validation");
    if (proposed.rationale && proposed.rationale !== validated.rationale) changes.push("rationale changed by schema validation");
    rows.push({
      status: changes.length ? "adjusted" : "accepted",
      subject: proposed.title || proposed.id,
      proposed: hypothesisText(proposed),
      validated: `${validated.title} · ${formatConfidence(validated.confidence)} · ${validated.rationale}`,
      detail: changes.length ? changes.join("; ") : "Accepted unchanged.",
    });
  }
  for (const proposed of record.proposedPlan) {
    const kept = run.plan.find((step) => step.action === proposed.action && step.target === proposed.target);
    const gate = run.guardrails.find((item) => item.action === proposed.action && (item.stepId === kept?.id || !kept));
    const policy = policyFor(proposed.action, run, gate?.policiesFired);
    if (!kept || gate?.verdict === "block") {
      rows.push({
        status: "blocked",
        subject: `${proposed.action} → ${proposed.target}`,
        proposed: stepText(proposed),
        validated: kept ? `${gate?.verdict}: ${gate?.reason}` : replacementText(run),
        detail: gate?.verdict === "block" ? gate.reason : "Hazard policy or schema validation removed this step from the plan.",
        policy,
      });
      continue;
    }
    const changes: string[] = [];
    if (proposed.rationale && proposed.rationale !== kept.rationale) changes.push("rationale changed by schema validation");
    if (gate?.verdict === "require_approval") changes.push(`Safety Critic requires approval (${gate.policiesFired.join(", ") || gate.reason})`);
    rows.push({
      status: changes.length ? "adjusted" : "accepted",
      subject: `${proposed.action} → ${proposed.target}`,
      proposed: stepText(proposed),
      validated: `${kept.action} → ${kept.target}${gate ? ` · ${gate.verdict}` : ""}`,
      detail: changes.length ? changes.join("; ") : "Accepted unchanged. The Safety Critic still decides execution.",
      policy: gate?.verdict === "require_approval" ? gate.policiesFired.join(", ") : undefined,
    });
  }
  return rows;
}

function policyFor(action: string, run: RunSnapshot, fired?: string[]): string | undefined {
  const fromGate = fired?.filter(Boolean).join(", ");
  if (fromGate) return fromGate;
  const matching = run.guardrails.find((item) => item.action === action && item.policiesFired.length > 0);
  if (matching && (matching.verdict === "block" || run.hazardReview?.naiveAction === action)) {
    return matching.policiesFired.join(", ");
  }
  if (run.hazardReview?.naiveAction === action) return "hazard policy";
  return undefined;
}

function replacementText(run: RunSnapshot): string {
  const step = run.plan[0];
  if (!step) return "No step remained after validation.";
  return `Plan kept ${step.action} → ${step.target}`;
}

function hypothesisText(item: ModelProposalHypothesis): string {
  const confidence = item.confidence == null ? "confidence not returned" : formatConfidence(item.confidence);
  return `${item.title} · ${confidence}${item.rationale ? ` · ${item.rationale}` : ""}`;
}

function stepText(item: ModelProposalStep): string {
  return `${item.action} → ${item.target}${item.rationale ? ` · ${item.rationale}` : ""}`;
}

function formatConfidence(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}

export function truncateText(value: string, limit = 180): string {
  const trimmed = value.trim();
  if (trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, limit - 1).trimEnd()}…`;
}
