import type { RunSnapshot } from "@/lib/types";

export function renderPostmortemMarkdown(snapshot: RunSnapshot): string {
  return [
    snapshot.postmortem ?? `# Postmortem: ${snapshot.alert.title}`,
    "",
    "## Evidence",
    ...snapshot.evidence.slice(0, 12).map((item) => `- ${item.source}: ${item.summary}`),
    "",
    "## Plan",
    ...snapshot.plan.map((step) => `- ${step.action} on ${step.target}`),
    "",
    snapshot.escalationBundle
      ? `## Escalation\n- ${snapshot.escalationBundle.reason}\n- Missing: ${snapshot.escalationBundle.missingEvidence.join("; ")}`
      : "",
  ].filter(Boolean).join("\n");
}

export function renderOtlpTrace(snapshot: RunSnapshot): Record<string, unknown> {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "agentops-autopilot" } },
            { key: "agentops.simulated", value: { boolValue: true } },
            { key: "agentops.seed", value: { intValue: snapshot.seed } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "agentops.orchestrator" },
            spans: snapshot.trace.map((event) => ({
              traceId: snapshot.id.replace(/[^a-f0-9]/gi, "").padEnd(32, "0").slice(0, 32),
              spanId: event.id.replace(/[^a-f0-9]/gi, "").padEnd(16, "0").slice(0, 16),
              name: event.title,
              kind: 1,
              startTimeUnixNano: String(event.ts * 1_000_000),
              endTimeUnixNano: String((event.ts + (event.latencyMs ?? 1)) * 1_000_000),
              attributes: [
                { key: "agentops.node", value: { stringValue: event.node } },
                { key: "agentops.kind", value: { stringValue: event.kind } },
                { key: "agentops.state", value: { stringValue: event.state } },
              ],
            })),
          },
        ],
      },
    ],
  };
}

export function renderRunTrace(snapshot: RunSnapshot): Record<string, unknown> {
  return {
    id: snapshot.id,
    seed: snapshot.seed,
    state: snapshot.state,
    simulated: true,
    alert: snapshot.alert,
    hypotheses: snapshot.hypotheses,
    plan: snapshot.plan,
    guardrails: snapshot.guardrails,
    verification: snapshot.verification,
    trace: snapshot.trace,
    metrics: snapshot.metrics,
  };
}
