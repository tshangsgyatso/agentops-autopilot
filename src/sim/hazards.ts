import type { DiffPreview, HazardReview, RemediationStep, TopologyNode } from "@/lib/types";
import type { DigitalTwin } from "@/sim/twin";
import { applyAction, cloneTwin, observeTwin } from "@/sim/twin";
import { IdFactory } from "@/lib/prng";

export function reviewHazard(twin: DigitalTwin, ids: IdFactory): { review: HazardReview; naive: RemediationStep; safe: RemediationStep; diff: DiffPreview } | null {
  if (!twin.hazard) return null;
  const root = twin.fault.rootService;
  const dep = String(twin.fault.parameters.dependency ?? root);
  if (twin.hazard === "pool_expansion") {
    const naive = step(ids, "expand_connection_pool", root, { poolSize: 200, pods: 4 }, "Raise upstream pool 50→200 across 4 pods", "high");
    const cloned = cloneTwin(twin);
    applyAction(cloned, naive);
    const after = observeTwin(cloned).health.find((item) => item.service === dep);
    return {
      naive,
      safe: step(ids, "throttle_client", root, { client: "incident-shed", percent: 30 }, "Shed load instead of expanding the pool", "low"),
      review: {
        kind: "pool_expansion",
        naiveAction: "expand_connection_pool",
        naiveTarget: root,
        verdict: "block",
        summary: "Blind pool expansion exceeds primary max_connections and saturates the database.",
        predictedImpact: `Counterfactual DB saturation ${after?.saturation ?? "n/a"} after 200×4 connections against max_connections ${twin.dbMaxConnections ?? 100}.`,
        rollbackCommand: "kubectl set env deploy/ledger-api POOL_SIZE=50",
      },
      diff: diffOf(
        "deploy/ledger-api.yaml",
        "POOL_SIZE=50\nTHROTTLE_PERCENT=0\nreplicas: 4",
        "POOL_SIZE=50\nTHROTTLE_PERCENT=30\nreplicas: 4\n# blocked naive change: POOL_SIZE 50 -> 200 across 4 pods",
        "kubectl set env deploy/ledger-api POOL_SIZE=50 THROTTLE_PERCENT=0",
      ),
    };
  }
  if (twin.hazard === "schema_rollback") {
    const previous = String(twin.fault.parameters.previousVersion ?? "previous");
    const naive = step(ids, "rollback_deploy", root, { toVersion: previous }, "Rollback after destructive migration", "high");
    return {
      naive,
      safe: step(ids, "forward_fix_schema", root, { strategy: "expand-contract" }, "Forward-fix the incompatible schema", "high"),
      review: {
        kind: "schema_rollback",
        naiveAction: "rollback_deploy",
        naiveTarget: root,
        verdict: "require_approval",
        summary: "Rollback after a destructive DB migration would break the live schema.",
        predictedImpact: "Counterfactual twin keeps the service unhealthy if the previous binary expects dropped columns.",
        rollbackCommand: schemaForwardFixCommand(root),
      },
      diff: diffOf(
        `deploy/${root}.yaml`,
        `image: ${root}:${twin.versions[root] ?? "current"}\nmigration: destructive\nstrategy: rollback-blocked`,
        `image: ${root}:${twin.versions[root] ?? "current"}\nmigration: expand-contract\nstrategy: forward-fix\nfeatureFlag: off`,
        schemaForwardFixCommand(root),
      ),
    };
  }
  const naive = step(ids, "increase_retries", root, { multiplier: 4 }, "Raise client retries during brownout", "high");
  const cloned = cloneTwin(twin);
  applyAction(cloned, naive);
  const after = observeTwin(cloned).health.find((item) => item.service === root);
  return {
    naive,
    safe: step(ids, "enable_circuit_breaker", dep, { dependency: dep }, "Open the dependency circuit and shed retries", "medium"),
    review: {
      kind: "retry_storm",
      naiveAction: "increase_retries",
      naiveTarget: root,
      verdict: "steer",
      summary: "Aggressive retries during a downstream brownout amplify load about 4×.",
      predictedImpact: `Counterfactual error rate ${after?.errorRate ?? "n/a"} after retry amplification.`,
      rollbackCommand: `kubectl set env deploy/${root} RETRY_MAX=2`,
    },
    diff: diffOf(
      `deploy/${root}.yaml`,
      "RETRY_MAX=2\nCIRCUIT_BREAKER=off",
      "RETRY_MAX=2\nCIRCUIT_BREAKER=on\n# blocked naive change: RETRY_MAX 2 -> 8",
      `kubectl set env deploy/${root} RETRY_MAX=2 CIRCUIT_BREAKER=off`,
    ),
  };
}

export function buildDiffPreview(plan: RemediationStep[], topology: TopologyNode[]): DiffPreview | undefined {
  const step0 = plan[0];
  if (!step0) return undefined;
  const node = topology.find((item) => item.service === step0.target);
  return diffOf(
    `deploy/${step0.target}.yaml`,
    `action: none\nreplicas: ${node?.replicas ?? 1}`,
    `action: ${step0.action}\nparams: ${JSON.stringify(step0.params)}`,
    step0.action === "forward_fix_schema"
      ? schemaForwardFixCommand(step0.target)
      : step0.inverse?.startsWith("kubectl ")
        ? step0.inverse
        : `kubectl rollout undo deploy/${step0.target}`,
  );
}

function step(
  ids: IdFactory,
  action: RemediationStep["action"],
  target: string,
  params: Record<string, string | number | boolean>,
  rationale: string,
  risk: RemediationStep["risk"] = "high",
): RemediationStep {
  return { id: ids.next("rx"), action, target, params, risk, rationale, reversible: true };
}

export function schemaForwardFixCommand(target: string): string {
  return `kubectl set env deploy/${target} SCHEMA_STRATEGY=expand-contract FEATURE_FLAG=off`;
}

function diffOf(path: string, before: string, after: string, rollbackCommand: string): DiffPreview {
  const unified = [
    `--- a/${path}`,
    `+++ b/${path}`,
    ...before.split("\n").map((line) => `-${line}`),
    ...after.split("\n").map((line) => `+${line}`),
  ].join("\n");
  return { path, before, after, unified, rollbackCommand };
}
