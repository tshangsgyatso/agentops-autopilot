import { searchIncidentMemory } from "@/memory/store";
import { truncateForPartialLoss } from "@/chaos/injector";
import type { ProductionTwin, ToolName } from "@/lib/types";

export interface ToolRuntime {
  twin: ProductionTwin;
  partial: boolean;
}

export async function runTool(
  tool: ToolName,
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<unknown> {
  switch (tool) {
    case "query_logs":
      return queryLogs(args, runtime);
    case "query_metrics":
      return queryMetrics(args, runtime);
    case "get_recent_deploys":
      return getRecentDeploys(args, runtime);
    case "inspect_service_topology":
      return inspectServiceTopology(args, runtime);
    case "search_incident_memory":
      return searchMemory(args);
    default:
      throw new Error(`Unknown tool ${tool as string}`);
  }
}

function queryLogs(args: Record<string, unknown>, runtime: ToolRuntime) {
  const service = String(args.service ?? "");
  const query = String(args.query ?? "").toLowerCase();
  const limit = Number(args.limit ?? 20);
  const matched = runtime.twin.logs.filter((line) => {
    const serviceOk = !service || line.service === service || runtime.twin.topology.some((node) => node.service === service && node.dependsOn.includes(line.service));
    const queryOk =
      !query ||
      line.message.toLowerCase().includes(query) ||
      line.signature.toLowerCase().includes(query) ||
      line.service.toLowerCase().includes(query);
    return serviceOk && queryOk;
  });
  const sliced = matched.slice(0, limit);
  const truncated = truncateForPartialLoss(sliced, runtime.partial);
  return {
    service,
    query,
    partial: truncated.partial,
    count: truncated.items.length,
    lines: truncated.items,
  };
}

function queryMetrics(args: Record<string, unknown>, runtime: ToolRuntime) {
  const service = String(args.service ?? "");
  const metric = args.metric ? String(args.metric) : "";
  const matched = runtime.twin.metrics.filter((point) => {
    const serviceOk = !service || point.service === service;
    const metricOk = !metric || point.name === metric;
    return serviceOk && metricOk;
  });
  const truncated = truncateForPartialLoss(matched, runtime.partial);
  return {
    service,
    partial: truncated.partial,
    metrics: truncated.items.map((point) => ({
      ...point,
      delta: Number((point.value - point.baseline).toFixed(4)),
      breached: point.baseline === 0 ? point.value > 0 : point.value > point.baseline * 1.8 || point.value < point.baseline * 0.5,
    })),
    health: runtime.twin.health.filter((item) => !service || item.service === service),
  };
}

function getRecentDeploys(args: Record<string, unknown>, runtime: ToolRuntime) {
  const service = String(args.service ?? "");
  const windowMinutes = Number(args.windowMinutes ?? 24 * 60);
  const clock = Date.parse(runtime.twin.clockIso);
  const deploys = runtime.twin.deploys
    .filter((deploy) => !service || deploy.service === service)
    .filter((deploy) => clock - Date.parse(deploy.deployedAt) <= windowMinutes * 60_000)
    .sort((a, b) => Date.parse(b.deployedAt) - Date.parse(a.deployedAt));
  return { service, windowMinutes, deploys };
}

function inspectServiceTopology(args: Record<string, unknown>, runtime: ToolRuntime) {
  const service = String(args.service ?? "");
  const root = runtime.twin.topology.find((node) => node.service === service);
  const neighbors = runtime.twin.topology.filter(
    (node) => node.service === service || root?.dependsOn.includes(node.service) || node.dependsOn.includes(service),
  );
  return {
    service,
    root,
    nodes: neighbors,
    health: runtime.twin.health,
  };
}

function searchMemory(args: Record<string, unknown>) {
  const hits = searchIncidentMemory({
    service: args.service ? String(args.service) : undefined,
    text: String(args.text ?? ""),
    limit: Number(args.limit ?? 3),
  });
  return { hits, count: hits.length };
}
