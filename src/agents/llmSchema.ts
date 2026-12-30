import type { FaultClass, Hypothesis, RemediationActionType, RemediationStep, RiskLevel } from "@/lib/types";

const FAULTS = new Set<FaultClass>([
  "bad_deploy",
  "memory_leak",
  "cache_stampede",
  "dependency_rate_limit",
  "db_lock_contention",
  "queue_backlog",
  "disk_exhaustion",
  "cert_or_dns_failure",
  "traffic_surge",
  "config_drift",
  "unknown",
]);

export const ALLOWED_ACTIONS = new Set<RemediationActionType>([
  "rollback_deploy",
  "scale_service",
  "enable_circuit_breaker",
  "flush_cache",
  "throttle_client",
  "expand_connection_pool",
  "increase_retries",
  "forward_fix_schema",
]);

export interface ValidatedAssist {
  hypotheses: Hypothesis[];
  plan: RemediationStep[];
}

export function validateAssist(parsed: Record<string, unknown>, options?: { requireComplete?: boolean }): ValidatedAssist | void {
  const requireComplete = options?.requireComplete === true;
  if (parsed.hypotheses != null || requireComplete) {
    if (!Array.isArray(parsed.hypotheses) || (requireComplete && parsed.hypotheses.length === 0)) {
      throw new Error("LLM hypotheses failed schema validation");
    }
    for (const item of parsed.hypotheses) {
      if (!item || typeof item !== "object") throw new Error("LLM hypothesis item failed schema validation");
      const row = item as Record<string, unknown>;
      if (typeof row.id !== "string" || !FAULTS.has(row.id as FaultClass) || typeof row.title !== "string" || typeof row.confidence !== "number") {
        throw new Error("LLM hypothesis fields failed schema validation");
      }
      if (!Number.isFinite(row.confidence) || row.confidence < 0 || row.confidence > 1) {
        throw new Error("LLM hypothesis confidence failed schema validation");
      }
    }
  }
  if (parsed.plan != null || requireComplete) {
    if (!Array.isArray(parsed.plan) || (requireComplete && parsed.plan.length === 0)) {
      throw new Error("LLM plan failed schema validation");
    }
    for (const item of parsed.plan) {
      if (!item || typeof item !== "object") throw new Error("LLM plan item failed schema validation");
      const row = item as Record<string, unknown>;
      if (typeof row.action !== "string" || !ALLOWED_ACTIONS.has(row.action as RemediationActionType) || typeof row.target !== "string" || !row.target.trim()) {
        throw new Error("LLM plan fields failed schema validation");
      }
      if (row.params != null && (typeof row.params !== "object" || Array.isArray(row.params))) {
        throw new Error("LLM plan params failed schema validation");
      }
    }
  }
  if (!requireComplete) return;
  return {
    hypotheses: (parsed.hypotheses as Hypothesis[]).map(normalizeHypothesis),
    plan: (parsed.plan as RemediationStep[]).map(normalizeStep),
  };
}

export function readModelProposal(parsed: Record<string, unknown>): {
  hypotheses: Array<{ id: string; title: string; confidence: number | null; rationale: string }>;
  plan: Array<{ action: string; target: string; rationale: string }>;
} {
  const hypotheses = Array.isArray(parsed.hypotheses) ? parsed.hypotheses.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    if (typeof row.id !== "string" || typeof row.title !== "string") return [];
    return [{
      id: row.id,
      title: row.title,
      confidence: typeof row.confidence === "number" && Number.isFinite(row.confidence) ? row.confidence : null,
      rationale: typeof row.rationale === "string" ? row.rationale : "",
    }];
  }) : [];
  const plan = Array.isArray(parsed.plan) ? parsed.plan.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    if (typeof row.action !== "string" || typeof row.target !== "string") return [];
    return [{
      action: row.action,
      target: row.target,
      rationale: typeof row.rationale === "string" ? row.rationale : "",
    }];
  }) : [];
  return { hypotheses, plan };
}

export function stripJsonFences(text: string): string {
  return text.replace(/```(?:json)?/gi, " ").replace(/```/g, " ").trim();
}

export function extractJson(text: string): Record<string, unknown> {
  const unfenced = stripJsonFences(text);
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("LLM response did not contain JSON");
  return JSON.parse(unfenced.slice(start, end + 1)) as Record<string, unknown>;
}

function normalizeHypothesis(item: Hypothesis): Hypothesis {
  return {
    id: item.id,
    title: String(item.title).slice(0, 160),
    confidence: Number(item.confidence),
    rationale: typeof item.rationale === "string" ? item.rationale.slice(0, 400) : "Model hypothesis",
    evidenceIds: Array.isArray(item.evidenceIds) ? item.evidenceIds.filter((id) => typeof id === "string").slice(0, 8) : [],
    contradictingEvidenceIds: Array.isArray(item.contradictingEvidenceIds)
      ? item.contradictingEvidenceIds.filter((id) => typeof id === "string").slice(0, 8)
      : [],
    contributions: Array.isArray(item.contributions) ? item.contributions.slice(0, 8) : [],
  };
}

function normalizeStep(item: RemediationStep): RemediationStep {
  const risk: RiskLevel = item.risk === "low" || item.risk === "medium" || item.risk === "high" ? item.risk : "high";
  const params = item.params && typeof item.params === "object" && !Array.isArray(item.params) ? item.params : {};
  return {
    id: typeof item.id === "string" && item.id ? item.id.slice(0, 80) : `model_${item.action}`,
    action: item.action,
    target: item.target.slice(0, 80),
    params,
    risk,
    rationale: typeof item.rationale === "string" ? item.rationale.slice(0, 280) : "Model-proposed remediation",
    reversible: item.reversible !== false,
    inverse: typeof item.inverse === "string" ? item.inverse.slice(0, 200) : undefined,
  };
}
