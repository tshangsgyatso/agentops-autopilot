import type { ToolName } from "@/lib/types";

export interface ToolSchema {
  name: ToolName;
  description: string;
  parameters: {
    type: "object";
    required: string[];
    properties: Record<string, { type: string; description: string }>;
  };
}

export const TOOL_SCHEMAS: Record<ToolName, ToolSchema> = {
  query_logs: {
    name: "query_logs",
    description: "Search structured production logs for a service and optional signature filter.",
    parameters: {
      type: "object",
      required: ["service"],
      properties: {
        service: { type: "string", description: "Service name to search" },
        query: { type: "string", description: "Free-text or signature filter" },
        limit: { type: "number", description: "Maximum log lines to return" },
      },
    },
  },
  query_metrics: {
    name: "query_metrics",
    description: "Read current golden-signal metrics versus baseline for a service.",
    parameters: {
      type: "object",
      required: ["service"],
      properties: {
        service: { type: "string", description: "Service name" },
        metric: { type: "string", description: "Optional metric name filter" },
      },
    },
  },
  get_recent_deploys: {
    name: "get_recent_deploys",
    description: "List recent deploys for a service, newest first.",
    parameters: {
      type: "object",
      required: ["service"],
      properties: {
        service: { type: "string", description: "Service name" },
        windowMinutes: { type: "number", description: "Lookback window in minutes" },
      },
    },
  },
  inspect_service_topology: {
    name: "inspect_service_topology",
    description: "Return dependency graph, tier, replica counts, and neighbor health.",
    parameters: {
      type: "object",
      required: ["service"],
      properties: {
        service: { type: "string", description: "Root service" },
      },
    },
  },
  search_incident_memory: {
    name: "search_incident_memory",
    description: "Retrieve similar historical incidents from persistent incident memory.",
    parameters: {
      type: "object",
      required: ["text"],
      properties: {
        service: { type: "string", description: "Optional service filter boost" },
        text: { type: "string", description: "Symptom text used for similarity search" },
        limit: { type: "number", description: "Maximum hits" },
      },
    },
  },
};

export function validateToolArgs(tool: ToolName, args: Record<string, unknown>): string | null {
  const schema = TOOL_SCHEMAS[tool];
  for (const key of schema.parameters.required) {
    const value = args[key];
    if (value === undefined || value === null || value === "") {
      return `Missing required argument '${key}' for ${tool}`;
    }
  }
  return null;
}
