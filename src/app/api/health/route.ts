import { hostedModelConfigured } from "@/agents/hostedModel";
import { connection } from "next/server";

export async function GET() {
  await connection();
  return Response.json({
    ok: true,
    service: "agentops-autopilot",
    engine: "Hosted model with Built-in Engine fallback",
    hostedModelConfigured: hostedModelConfigured(),
    simulated: true,
    ts: new Date().toISOString(),
  });
}
