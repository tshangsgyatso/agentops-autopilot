import type { CounterfactualResult, RemediationStep } from "@/lib/types";
import { applyAction, cloneTwin, observeTwin, type DigitalTwin } from "@/sim/twin";

export function dryRunCandidate(twin: DigitalTwin, step: RemediationStep, rootService: string): {
  recovery: number;
  before: number;
  after: number;
} {
  const before = observeTwin(twin).health.find((item) => item.service === rootService)?.errorRate ?? 0;
  const cloned = cloneTwin(twin);
  applyAction(cloned, { action: step.action, target: step.target, params: step.params });
  const after = observeTwin(cloned).health.find((item) => item.service === rootService)?.errorRate ?? before;
  const beforeError = Number(before.toFixed(4));
  const afterError = Number(after.toFixed(4));
  return { recovery: Number((beforeError - afterError).toFixed(4)), before: beforeError, after: afterError };
}

export function dryRunHypothesis(
  twin: DigitalTwin,
  hypothesisId: CounterfactualResult["hypothesisId"],
  step: RemediationStep,
  rootService: string,
): CounterfactualResult {
  const predicted = dryRunCandidate(twin, step, rootService);
  return {
    hypothesisId,
    action: step.action,
    target: step.target,
    predictedRecovery: predicted.recovery,
    beforeError: predicted.before,
    afterError: predicted.after,
  };
}
