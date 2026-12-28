import { createId } from "@/lib/ids";
import type {
  EvidenceItem,
  MemoryHit,
  ToolCallRecord,
  TriageResult,
} from "@/lib/types";
import type { ToolExecutor } from "@/tools/executor";

export interface InvestigationResult {
  toolCalls: ToolCallRecord[];
  evidence: EvidenceItem[];
  memoryHits: MemoryHit[];
}

export async function runInvestigatorAgent(
  triage: TriageResult,
  executor: ToolExecutor,
): Promise<InvestigationResult> {
  const toolCalls: ToolCallRecord[] = [];
  const evidence: EvidenceItem[] = [];
  let memoryHits: MemoryHit[] = [];

  for (const planStep of triage.investigationPlan) {
    const call = await executor.execute(planStep.tool, planStep.args);
    toolCalls.push(call);
    evidence.push(...evidenceFromCall(call));

    if (call.partial || !call.ok) {
      const complement = complementaryTool(planStep.tool);
      if (complement && !toolCalls.some((item) => item.tool === complement && item.ok)) {
        const followUp = await executor.execute(complement, planStep.args);
        toolCalls.push(followUp);
        evidence.push(...evidenceFromCall(followUp));
      }
    }

    if (planStep.tool === "search_incident_memory" && call.ok) {
      memoryHits = extractHits(call.output);
    }
  }

  if (memoryHits.length === 0) {
    const memoryCall = toolCalls.find((item) => item.tool === "search_incident_memory");
    if (memoryCall) memoryHits = extractHits(memoryCall.output);
  }

  return { toolCalls, evidence, memoryHits };
}

function complementaryTool(tool: TriageResult["investigationPlan"][number]["tool"]) {
  if (tool === "query_logs") return "query_metrics" as const;
  if (tool === "query_metrics") return "query_logs" as const;
  return null;
}

function evidenceFromCall(call: ToolCallRecord): EvidenceItem[] {
  if (!call.ok) {
    return [
      {
        id: createId("ev"),
        source: call.tool,
        summary: `${call.tool} failed`,
        detail: call.error ?? "tool failed",
        weight: 0.1,
      },
    ];
  }

  const items: EvidenceItem[] = [];
  const output = call.output as Record<string, unknown>;

  if (call.tool === "query_logs") {
    const lines = Array.isArray(output.lines) ? output.lines : [];
    for (const line of lines.slice(0, 6) as Array<{ id?: string; message?: string; signature?: string; level?: string }>) {
      items.push({
        id: line.id ?? createId("ev"),
        source: "query_logs",
        summary: `${line.level ?? "log"} ${line.signature ?? ""}`.trim(),
        detail: line.message ?? JSON.stringify(line),
        weight: line.level === "error" ? 0.86 : 0.55,
      });
    }
  } else if (call.tool === "query_metrics") {
    const metrics = Array.isArray(output.metrics) ? output.metrics : [];
    for (const metric of metrics as Array<{ name: string; service: string; value: number; baseline: number; breached?: boolean }>) {
      items.push({
        id: createId("ev"),
        source: "query_metrics",
        summary: `${metric.service} ${metric.name}=${metric.value} (baseline ${metric.baseline})`,
        detail: JSON.stringify(metric),
        weight: metric.breached ? 0.9 : 0.4,
      });
    }
  } else if (call.tool === "get_recent_deploys") {
    const deploys = Array.isArray(output.deploys) ? output.deploys : [];
    for (const deploy of deploys as Array<{ id: string; service: string; version: string; deployedAt: string; change: string; canaryPercent?: number }>) {
      items.push({
        id: deploy.id,
        source: "get_recent_deploys",
        summary: `${deploy.service} ${deploy.version} at ${deploy.deployedAt}`,
        detail: deploy.change,
        weight: 0.8,
      });
    }
  } else if (call.tool === "inspect_service_topology") {
    items.push({
      id: createId("ev"),
      source: "inspect_service_topology",
      summary: `Topology snapshot for ${String(output.service ?? "service")}`,
      detail: JSON.stringify(output.nodes ?? output),
      weight: 0.5,
    });
  } else if (call.tool === "search_incident_memory") {
    const hits = extractHits(call.output);
    for (const hit of hits) {
      items.push({
        id: hit.incidentId,
        source: "memory",
        summary: `Memory hit ${hit.title} (${Math.round(hit.similarity * 100)}%)`,
        detail: `${hit.rootCause} → ${hit.remediation}`,
        weight: hit.similarity,
      });
    }
  } else if (output.fallback) {
    items.push({
      id: createId("ev"),
      source: call.tool,
      summary: `Fallback evidence from ${call.tool}`,
      detail: JSON.stringify(output),
      weight: 0.45,
    });
  }

  if (call.partial) {
    items.push({
      id: createId("ev"),
      source: call.tool,
      summary: `${call.tool} returned partial telemetry`,
      detail: "Investigator requested complementary evidence because the primary tool result was incomplete.",
      weight: 0.3,
    });
  }

  return items;
}

function extractHits(output: unknown): MemoryHit[] {
  if (!output || typeof output !== "object") return [];
  const hits = (output as { hits?: MemoryHit[] }).hits;
  return Array.isArray(hits) ? hits : [];
}
