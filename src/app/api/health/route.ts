import { connection } from "next/server";

export async function GET() {
  await connection();
  return Response.json({
    ok: true,
    service: "agentops-autopilot",
    engine: "Built-in Engine",
    simulated: true,
    ts: new Date().toISOString(),
  });
}
