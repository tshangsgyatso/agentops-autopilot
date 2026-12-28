import { createId } from "@/lib/ids";
import { clamp } from "@/lib/sleep";
import type { AlertPayload, InvestigationStep, ProductionTwin, Severity, TriageResult } from "@/lib/types";

export function runTriageAgent(alert: AlertPayload, twin: ProductionTwin): TriageResult {
  const errorRate = alert.errorRate ?? twin.health.find((item) => item.service === alert.service)?.errorRate ?? 0;
  const p99 = alert.p99LatencyMs ?? twin.health.find((item) => item.service === alert.service)?.p99LatencyMs ?? 0;
  const saturation = alert.saturation ?? twin.health.find((item) => item.service === alert.service)?.saturation ?? 0;
  const root = twin.topology.find((node) => node.service === alert.service);
  const tierBoost = root?.tier === "tier-0" ? 0.18 : root?.tier === "tier-1" ? 0.08 : 0;

  const score = clamp(
    errorRate * 3 + (p99 > 1500 ? 0.28 : p99 > 700 ? 0.12 : 0) + saturation * 0.15 + tierBoost,
    0,
    1.4,
  );
  const severity: Severity =
    score >= 0.72 || (errorRate >= 0.1 && root?.tier === "tier-0") ? "SEV-1" : score >= 0.38 ? "SEV-2" : "SEV-3";

  const affectedServices = twin.health.filter((item) => !item.healthy).map((item) => item.service);
  if (!affectedServices.includes(alert.service)) affectedServices.unshift(alert.service);

  const blastRadius = unique([
    alert.service,
    ...(root?.dependsOn ?? []),
    ...twin.topology.filter((node) => node.dependsOn.includes(alert.service)).map((node) => node.service),
    ...affectedServices,
  ]);

  const investigationPlan: InvestigationStep[] = [
    step("query_metrics", "Establish golden-signal breach versus baseline", { service: alert.service }),
    step("query_logs", "Extract dominant error signatures around alert start", { service: alert.service, limit: 20 }),
    step("get_recent_deploys", "Correlate change events with incident start", { service: alert.service, windowMinutes: 360 }),
    step("inspect_service_topology", "Map blast radius and dependency health", { service: alert.service }),
    step("search_incident_memory", "Recall similar historical incidents", {
      service: alert.service,
      text: `${alert.title} ${alert.summary}`,
      limit: 3,
    }),
  ];

  const customerImpact =
    severity === "SEV-1"
      ? "Customer-facing path is impaired; revenue or login availability is at risk."
      : severity === "SEV-2"
        ? "Degraded experience for a major surface; error budget is burning."
        : "Limited impact; investigate before customer-visible SLO breach.";

  return {
    severity,
    blastRadius,
    affectedServices,
    customerImpact,
    confidence: Number(clamp(0.55 + score * 0.4, 0.55, 0.96).toFixed(2)),
    rationale: `Score ${score.toFixed(2)} from errorRate=${errorRate}, p99=${p99}ms, saturation=${saturation}, tier=${root?.tier ?? "unknown"}.`,
    investigationPlan,
  };
}

function step(
  tool: InvestigationStep["tool"],
  reason: string,
  args: InvestigationStep["args"],
): InvestigationStep {
  return { id: createId("step"), tool, reason, args };
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
