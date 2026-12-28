import type { ToolName } from "@/lib/types";

export interface ToolSchema {
  name: ToolName;
  description: string;
  parameters: {
    type: "object";
    required: string[];
    properties: Record<string, { type: "string" | "number"; description: string }>;
  };
}

export const TOOL_SCHEMAS: Record<ToolName, ToolSchema> = {
  query_logs: {
    name: "query_logs",
    description: "Search simulated structured logs for a service.",
    parameters: {
      type: "object",
      required: ["service"],
      properties: {
        service: { type: "string", description: "Service name" },
        query: { type: "string", description: "Optional filter" },
        limit: { type: "number", description: "Max lines" },
      },
    },
  },
  query_metrics: {
    name: "query_metrics",
    description: "Read simulated golden-signal metrics and series.",
    parameters: {
      type: "object",
      required: ["service"],
      properties: {
        service: { type: "string", description: "Service name" },
        metric: { type: "string", description: "Optional metric filter" },
      },
    },
  },
  get_recent_deploys: {
    name: "get_recent_deploys",
    description: "List simulated deploys for a service.",
    parameters: {
      type: "object",
      required: ["service"],
      properties: {
        service: { type: "string", description: "Service name" },
        windowMinutes: { type: "number", description: "Lookback window" },
      },
    },
  },
  inspect_service_topology: {
    name: "inspect_service_topology",
    description: "Return simulated dependency graph and neighbor health.",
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
    description: "Search session and seed incident memory.",
    parameters: {
      type: "object",
      required: ["text"],
      properties: {
        service: { type: "string", description: "Optional service" },
        text: { type: "string", description: "Symptom text" },
        limit: { type: "number", description: "Max hits" },
      },
    },
  },
};

export function validateToolArgs(tool: ToolName, args: Record<string, unknown>): string | null {
  const schema = TOOL_SCHEMAS[tool];
  if (!schema) return `Unknown tool ${tool}`;
  for (const key of schema.parameters.required) {
    if (args[key] === undefined || args[key] === null || args[key] === "") {
      return `Missing required argument '${key}' for ${tool}`;
    }
  }
  for (const [key, spec] of Object.entries(schema.parameters.properties)) {
    if (args[key] === undefined) continue;
    if (spec.type === "string" && typeof args[key] !== "string") return `Argument '${key}' for ${tool} must be a string`;
    if (spec.type === "number" && typeof args[key] !== "number") return `Argument '${key}' for ${tool} must be a number`;
  }
  return null;
}
