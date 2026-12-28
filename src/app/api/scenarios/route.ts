import { listScenarioSummaries } from "@/scenarios/catalog";
import { TOOL_SCHEMAS } from "@/tools/schemas";

export async function GET() {
  return Response.json({
    engineLabel: "Built-in Engine (deterministic, no external LLM call)",
    scenarios: listScenarioSummaries(),
    tools: Object.values(TOOL_SCHEMAS),
  });
}
