import { truncateForPartialLoss } from "@/chaos/injector";
import { searchMemory } from "@/memory/session";
import type { MemoryRecord, ToolName } from "@/lib/types";
import { observeTwin, type DigitalTwin } from "@/sim/twin";

export interface ToolRuntime {
  twin: DigitalTwin;
  memory: MemoryRecord[];
  partial: boolean;
}

export async function runTool(tool: ToolName, args: Record<string, unknown>, runtime: ToolRuntime): Promise<unknown> {
  const observed = observeTwin(runtime.twin);
  switch (tool) {
    case "query_logs":
      return queryLogs(args, observed, runtime.partial);
    case "query_metrics":
      return queryMetrics(args, observed, runtime.partial);
    case "get_recent_deploys":
      return getRecentDeploys(args, observed);
    case "inspect_service_topology":
      return inspectTopology(args, observed);
    case "search_incident_memory":
      return {
        simulated: true,
        hits: searchMemory(runtime.memory, {
          service: typeof args.service === "string" ? args.service : undefined,
          text: String(args.text ?? ""),
          limit: typeof args.limit === "number" ? args.limit : 4,
        }),
      };
    default:
      throw new Error(`Unknown tool ${String(tool)}`);
  }
}

function queryLogs(args: Record<string, unknown>, observed: ReturnType<typeof observeTwin>, partial: boolean) {
  const service = String(args.service ?? "");
  const query = String(args.query ?? "").toLowerCase();
  const limit = typeof args.limit === "number" ? args.limit : 20;
  const matched = observed.logs.filter((line) => {
    const serviceOk = !service || line.service === service || line.service.startsWith(`${service}-`);
    const queryOk = !query || line.message.toLowerCase().includes(query) || line.signature.toLowerCase().includes(query);
    return serviceOk && queryOk;
  });
  const truncated = truncateForPartialLoss(matched.slice(0, limit), partial);
  return {
    simulated: true,
    label: "simulated telemetry",
    service,
    partial: truncated.partial,
    degraded: truncated.partial,
    evidenceQuality: truncated.partial ? 0.4 : 1,
    lines: truncated.items,
  };
}

function queryMetrics(args: Record<string, unknown>, observed: ReturnType<typeof observeTwin>, partial: boolean) {
  const service = String(args.service ?? "");
  const metric = typeof args.metric === "string" ? args.metric : "";
  const matched = observed.metrics.filter((point) => (!service || point.service === service) && (!metric || point.name === metric));
  const truncated = truncateForPartialLoss(matched, partial);
  return {
    simulated: true,
    label: "simulated telemetry",
    service,
    partial: truncated.partial,
    degraded: truncated.partial,
    evidenceQuality: truncated.partial ? 0.4 : 1,
    metrics: truncated.items.map((point) => ({
      ...point,
      breached: point.value > point.baseline * 1.6 || (point.name === "cache_hit_rate" && point.value < point.baseline * 0.5),
    })),
    series: observed.series.filter((item) => !service || item.service === service),
    health: observed.health.filter((item) => !service || item.service === service),
  };
}

function getRecentDeploys(args: Record<string, unknown>, observed: ReturnType<typeof observeTwin>) {
  const service = String(args.service ?? "");
  const windowMinutes = typeof args.windowMinutes === "number" ? args.windowMinutes : 24 * 60;
  const clock = Date.parse(observed.clockIso);
  const deploys = observed.deploys
    .filter((deploy) => !service || deploy.service === service)
    .filter((deploy) => clock - Date.parse(deploy.deployedAt) <= windowMinutes * 60_000);
  return { simulated: true, label: "simulated telemetry", service, windowMinutes, deploys };
}

function inspectTopology(args: Record<string, unknown>, observed: ReturnType<typeof observeTwin>) {
  const service = String(args.service ?? "");
  const root = observed.topology.find((node) => node.service === service);
  return {
    simulated: true,
    label: "simulated telemetry",
    service,
    root,
    nodes: observed.topology,
    health: observed.health,
    clockIso: observed.clockIso,
  };
}
