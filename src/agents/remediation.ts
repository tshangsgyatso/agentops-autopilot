import { createId } from "@/lib/ids";
import type { Hypothesis, ProductionTwin, RemediationStep, TriageResult } from "@/lib/types";

export function runRemediationPlanner(
  triage: TriageResult,
  hypotheses: Hypothesis[],
  twin: ProductionTwin,
): RemediationStep[] {
  const top = hypotheses[0];
  const service = twin.alert.service;
  const latestDeploy = [...twin.deploys].sort((a, b) => Date.parse(b.deployedAt) - Date.parse(a.deployedAt))[0];
  const node = twin.topology.find((item) => item.service === service);

  if (!top || top.confidence < 0.4) {
    return [
      step("throttle_client", service, { client: "anonymous-burst", percent: 20 }, "low", "Low-confidence diagnosis: shed a slice of traffic while a human investigates.", true, "remove_throttle"),
    ];
  }

  switch (top.id) {
    case "bad_canary_deploy":
      return [
        step(
          "rollback_deploy",
          service,
          { toVersion: latestDeploy?.previousVersion ?? "previous", fromVersion: latestDeploy?.version ?? "current" },
          "high",
          "Canary error rate is isolated to the new version; rollback restores the last known good build.",
          true,
          `redeploy ${latestDeploy?.version ?? "current"}`,
        ),
        step("throttle_client", service, { client: "canary", percent: 100 }, "low", "Stop canary traffic immediately while rollback completes.", true, "restore_canary"),
      ];
    case "cache_stampede":
      return [
        step(
          "scale_service",
          service,
          { replicas: Math.min((node?.replicas ?? 8) + 4, node?.maxReplicas ?? 16) },
          "medium",
          "Add catalog capacity so the database can drain the miss storm.",
          true,
          "scale_down",
        ),
        step(
          "enable_circuit_breaker",
          "postgres-catalog",
          { dependency: "postgres-catalog" },
          "medium",
          "Shed catalog reads that cannot acquire a database connection. Cache flush is withheld because it can worsen an active stampede.",
          true,
          "disable_circuit_breaker",
        ),
      ];
    case "dependency_rate_limit":
      return [
        step(
          "enable_circuit_breaker",
          "card-processor",
          { dependency: "card-processor" },
          "medium",
          "Open the breaker to the rate-limited processor so retries stop amplifying 429s.",
          true,
          "disable_circuit_breaker",
        ),
        step(
          "throttle_client",
          "payments-gateway",
          { client: "retry-storm", percent: 50 },
          "low",
          "Cut retry amplification in half while the vendor recovers.",
          true,
          "remove_throttle",
        ),
      ];
    case "memory_leak_deploy":
      return [
        step(
          "rollback_deploy",
          service,
          { toVersion: latestDeploy?.previousVersion ?? "previous", fromVersion: latestDeploy?.version ?? "current" },
          "high",
          "Heap growth started with the current version; rollback removes the leaking build.",
          true,
          `redeploy ${latestDeploy?.version ?? "current"}`,
        ),
        step(
          "scale_service",
          service,
          { replicas: Math.min((node?.replicas ?? 8) + 2, node?.maxReplicas ?? 16) },
          "medium",
          "Temporary replica bump covers login traffic during the rolling rollback.",
          true,
          "scale_down",
        ),
      ];
    default:
      return [
        step(
          "scale_service",
          service,
          { replicas: Math.min((node?.replicas ?? 4) + 2, node?.maxReplicas ?? 8) },
          "medium",
          `Generic mitigation for ${triage.severity} while root cause remains uncertain.`,
          true,
          "scale_down",
        ),
      ];
  }
}

function step(
  action: RemediationStep["action"],
  target: string,
  params: RemediationStep["params"],
  risk: RemediationStep["risk"],
  rationale: string,
  reversible: boolean,
  inverse?: string,
): RemediationStep {
  return { id: createId("rx"), action, target, params, risk, rationale, reversible, inverse };
}
