import { sanitizeText } from "@/lib/redact";
import { decideRun, getRun } from "@/runtime/runs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  if (!getRun(id)) return Response.json({ error: "Run not found" }, { status: 404 });

  try {
    const body = (await request.json()) as {
      decisions?: Array<{ stepId?: string; decision?: string; note?: string }>;
    };
    const decisions = (body.decisions ?? []).map((item) => ({
      stepId: sanitizeText(item.stepId, 80),
      decision: item.decision === "approve" ? ("approve" as const) : ("reject" as const),
      note: sanitizeText(item.note, 280),
    }));
    const run = decideRun(id, decisions, "operator");
    return Response.json({ run });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Decision failed" }, { status: 409 });
  }
}
