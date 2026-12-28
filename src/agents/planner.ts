import { candidateActions } from "@/sim/faults";
import type {
  CounterfactualResult,
  DeployRecord,
  FaultClass,
  Hypothesis,
  MemoryRecord,
  RemediationActionType,
  RemediationStep,
  TopologyNode,
} from "@/lib/types";
import { IdFactory } from "@/lib/prng";
import { memoryActionPrior } from "@/memory/session";

export interface PlannerObservation {
  topology: TopologyNode[];
  deploys: Array<Pick<DeployRecord, "service" | "version" | "previousVersion">>;
  alertService: string;
}

export function planRemediation(options: {
  hypotheses: Hypothesis[];
  observation: PlannerObservation;
  memory: MemoryRecord[];
  ids: IdFactory;
  dryRun: (step: RemediationStep, hypothesisId: FaultClass) => CounterfactualResult;
}): { plan: RemediationStep[]; counterfactuals: CounterfactualResult[] } {
  const top = options.hypotheses.slice(0, 2);
  const counterfactuals: CounterfactualResult[] = [];
  for (const hypothesis of top) {
    for (const action of candidateActions(hypothesis.id)) {
      const candidate = buildStep(action, hypothesis.id, options.observation, options.ids);
      counterfactuals.push(options.dryRun(candidate, hypothesis.id));
    }
  }

  const primary = options.hypotheses[0];
  const memoryAction = primary ? memoryActionPrior(options.memory, primary.id) : null;
  const candidates = candidateActions(primary?.id ?? "unknown").map((action) => {
    const step = buildStep(action, primary?.id ?? "unknown", options.observation, options.ids);
    const cf = counterfactuals.find((item) => item.hypothesisId === (primary?.id ?? "unknown") && item.action === action);
    const predictedRecovery = cf?.predictedRecovery ?? 0;
    const safetyFactor = action === "rollback_deploy" || action === "flush_cache" ? 0.7 : action === "scale_service" ? 0.85 : 1;
    const memoryBoost = memoryAction === action ? 0.15 : 0;
    return { ...step, predictedRecovery, safetyFactor, score: predictedRecovery * safetyFactor + memoryBoost };
  });

  candidates.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const plan = candidates.filter((step, index) => index === 0 || (step.predictedRecovery ?? 0) > 0.01).slice(0, 2);
  if (plan.length === 0 && candidates[0]) plan.push(candidates[0]);
  return { plan, counterfactuals };
}

function buildStep(
  action: RemediationActionType,
  faultClass: FaultClass,
  observation: PlannerObservation,
  ids: IdFactory,
): RemediationStep {
  const root = observation.topology.find((node) => node.service === observation.alertService)
    ?? observation.topology.find((node) => node.tier === "tier-0")
    ?? observation.topology[0];
  const alertService = root?.service ?? observation.alertService;
  const dep = root?.dependsOn.find((name) => !name.endsWith("-cache")) ?? root?.dependsOn[0] ?? alertService;
  const deploy = observation.deploys.find((item) => item.service === alertService);
  const target =
    action === "enable_circuit_breaker" ? dep :
    action === "flush_cache" ? (observation.topology.find((node) => node.service === `${alertService}-cache`)?.service ?? alertService) :
    alertService;
  const params: Record<string, string | number | boolean> =
    action === "rollback_deploy"
      ? { toVersion: deploy?.previousVersion ?? "previous", fromVersion: deploy?.version ?? "current" }
      : action === "scale_service"
        ? { replicas: Math.min((root?.replicas ?? 8) + 2, root?.maxReplicas ?? 16) }
        : action === "throttle_client"
          ? { client: "incident-shed", percent: 30 }
          : action === "enable_circuit_breaker"
            ? { dependency: dep }
            : { confirm: true };

  return {
    id: ids.next("rx"),
    action,
    target,
    params,
    risk: "low",
    rationale: `Candidate ${action} for diagnosed class ${faultClass} on observed service ${target}.`,
    reversible: action !== "flush_cache",
    inverse: rollbackCommand(action, target),
  };
}

export function rollbackCommand(action: RemediationActionType, target: string): string {
  if (action === "forward_fix_schema") return `kubectl set env deploy/${target} SCHEMA_STRATEGY=expand-contract FEATURE_FLAG=off`;
  if (action === "rollback_deploy") return `kubectl rollout undo deploy/${target}`;
  if (action === "throttle_client") return `kubectl set env deploy/${target} THROTTLE_PERCENT=0`;
  if (action === "enable_circuit_breaker") return `kubectl set env deploy/${target} CIRCUIT_BREAKER=off`;
  if (action === "scale_service") return `kubectl rollout undo deploy/${target}`;
  if (action === "flush_cache") return `kubectl rollout restart deploy/${target}`;
  return `kubectl rollout undo deploy/${target}`;
}
