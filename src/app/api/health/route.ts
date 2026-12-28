export async function GET() {
  return Response.json({
    ok: true,
    service: "agentops-autopilot",
    engine: "Built-in Engine",
    ts: new Date().toISOString(),
  });
}
