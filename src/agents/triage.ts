import type { AlertPayload, InvestigationStep, Severity, TopologyNode, TriageResult } from "@/lib/types";
import { IdFactory } from "@/lib/prng";

export function runTriageAgent(
  alert: AlertPayload,
  topology: TopologyNode[],
  ids: IdFactory,
): TriageResult {
  const errorRate = alert.errorRate ?? 0.05;
  const p99 = alert.p99LatencyMs ?? 400;
  const saturation = alert.saturation ?? 0.5;
  const root = topology.find((node) => node.service === alert.service);
  const score = errorRate * 3 + (p99 > 1200 ? 0.25 : 0.1) + saturation * 0.15 + (root?.tier === "tier-0" ? 0.15 : 0.05);
  const severity: Severity = score >= 0.7 ? "SEV-1" : score >= 0.38 ? "SEV-2" : "SEV-3";
  const blastRadius = [
    alert.service,
    ...(root?.dependsOn ?? []),
    ...topology.filter((node) => node.dependsOn.includes(alert.service)).map((node) => node.service),
  ];

  const investigationPlan: InvestigationStep[] = [
    { id: ids.next("step"), tool: "query_metrics", reason: "Initial golden-signal read", args: { service: alert.service } },
    { id: ids.next("step"), tool: "inspect_service_topology", reason: "Map dependencies before adaptive investigation", args: { service: alert.service } },
  ];

  return {
    severity,
    blastRadius: [...new Set(blastRadius)],
    affectedServices: [alert.service],
    customerImpact: severity === "SEV-1" ? "Tier-0 path impaired in the simulated twin." : "Degraded simulated service health.",
    confidence: Number(Math.min(0.95, 0.55 + score / 3).toFixed(2)),
    rationale: `Triage used alert fields and topology only. Score ${score.toFixed(2)}.`,
    investigationPlan,
  };
}
