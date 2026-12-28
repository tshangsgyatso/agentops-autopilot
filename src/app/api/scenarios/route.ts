import { connection } from "next/server";
import { SEED_MEMORY } from "@/memory/seed";
import { listScenarioSummaries } from "@/sim/generate";
import { TOOL_SCHEMAS } from "@/tools/schemas";

export async function GET() {
  await connection();
  return Response.json({
    engineLabel: "Built-in Engine (deterministic, no external LLM call)",
    simulated: true,
    scenarios: listScenarioSummaries(),
    tools: Object.values(TOOL_SCHEMAS),
    seedMemory: SEED_MEMORY,
  });
}
