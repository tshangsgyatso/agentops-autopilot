import { getRun } from "@/runtime/runs";

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const run = getRun(id);
  if (!run) return Response.json({ error: "Run not found" }, { status: 404 });
  return Response.json({ run });
}
