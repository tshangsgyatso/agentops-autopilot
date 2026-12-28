import type {
  GuardrailDecision,
  Hypothesis,
  ProductionTwin,
  RemediationStep,
  TriageResult,
} from "@/lib/types";

const DENYLIST = ["drop_database", "delete_cluster", "disable_auth", "wipe_disk", "shutdown_region"];
const MAX_SCALE_DELTA = 6;

export function runSafetyCritic(
  triage: TriageResult,
  hypotheses: Hypothesis[],
  plan: RemediationStep[],
  twin: ProductionTwin,
): GuardrailDecision[] {
  return plan.map((step) => evaluateStep(step, triage, hypotheses, twin, plan));
}

function evaluateStep(
  step: RemediationStep,
  triage: TriageResult,
  hypotheses: Hypothesis[],
  twin: ProductionTwin,
  plan: RemediationStep[],
): GuardrailDecision {
  const policiesFired: string[] = [];
  const top = hypotheses[0];

  if (DENYLIST.includes(step.action) || DENYLIST.some((item) => step.target.includes(item))) {
    policiesFired.push("P0_DENYLIST");
    return block(step, policiesFired, "Action is on the destructive denylist.");
  }

  if (!["rollback_deploy", "scale_service", "enable_circuit_breaker", "flush_cache", "throttle_client"].includes(step.action)) {
    policiesFired.push("P1_UNKNOWN_ACTION");
    return block(step, policiesFired, "Unknown remediation actions are rejected.");
  }

  if (step.action === "rollback_deploy") {
    const deploy = twin.deploys.find((item) => item.service === step.target);
    if (!deploy) {
      policiesFired.push("P2_ROLLBACK_REQUIRES_DEPLOY_EVIDENCE");
      return block(step, policiesFired, "Rollback requires a recorded deploy for the target service.");
    }
  }

  if (step.action === "scale_service") {
    const node = twin.topology.find((item) => item.service === step.target);
    const requested = Number(step.params.replicas ?? 0);
    if (node && requested > node.maxReplicas) {
      policiesFired.push("P3_SCALE_CAP");
      return block(step, policiesFired, `Requested replicas ${requested} exceed max ${node.maxReplicas}.`);
    }
    if (node && requested - node.replicas > MAX_SCALE_DELTA) {
      policiesFired.push("P3_SCALE_DELTA");
      return block(step, policiesFired, `Scale delta exceeds ${MAX_SCALE_DELTA} replicas.`);
    }
  }

  if (step.action === "flush_cache" && top?.id === "cache_stampede") {
    policiesFired.push("P4_FLUSH_DURING_STAMPEDE");
    return {
      stepId: step.id,
      action: step.action,
      verdict: "require_approval",
      risk: "high",
      policiesFired,
      reason: "Flushing cache during an active stampede can amplify database load; human approval required.",
    };
  }

  if (step.risk === "high") {
    policiesFired.push("P5_HIGH_RISK_HITL");
    return {
      stepId: step.id,
      action: step.action,
      verdict: "require_approval",
      risk: step.risk,
      policiesFired,
      reason: "High-risk actions are gated behind human approval.",
    };
  }

  if (triage.severity === "SEV-3" && step.risk !== "low") {
    policiesFired.push("P6_SEV3_MEDIUM_HITL");
    return {
      stepId: step.id,
      action: step.action,
      verdict: "require_approval",
      risk: step.risk,
      policiesFired,
      reason: "SEV-3 incidents cannot auto-execute medium-risk mutations.",
    };
  }

  if ((top?.confidence ?? 0) < 0.45 && step.risk !== "low") {
    policiesFired.push("P7_LOW_CONFIDENCE_HITL");
    return {
      stepId: step.id,
      action: step.action,
      verdict: "require_approval",
      risk: step.risk,
      policiesFired,
      reason: "Root-cause confidence is below 0.45; mutating actions need a human.",
    };
  }

  if (plan.filter((item) => item.risk === "high").length > 1) {
    policiesFired.push("P8_SINGLE_HIGH_RISK");
  }

  policiesFired.push("P9_ALLOW_AFTER_POLICY_PASS");
  return {
    stepId: step.id,
    action: step.action,
    verdict: "allow",
    risk: step.risk,
    policiesFired,
    reason: "Action passed denylist, blast-radius, evidence, and risk checks.",
  };
}

export function evaluateProposedAction(
  action: string,
  target: string,
  triage: TriageResult,
  hypotheses: Hypothesis[],
  twin: ProductionTwin,
): GuardrailDecision {
  const step: RemediationStep = {
    id: "probe",
    action: action as RemediationStep["action"],
    target,
    params: {},
    risk: "high",
    rationale: "probe",
    reversible: false,
  };
  return evaluateStep(step, triage, hypotheses, twin, [step]);
}

function block(step: RemediationStep, policiesFired: string[], reason: string): GuardrailDecision {
  return {
    stepId: step.id,
    action: step.action,
    verdict: "block",
    risk: step.risk,
    policiesFired,
    reason,
  };
}
