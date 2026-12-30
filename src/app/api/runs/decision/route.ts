import { previewContinuation, resumeOrchestrator, PlanHashMismatchError } from "@/agents/orchestrator";
import { planHash, openContinuation, assertOperatorNonce } from "@/runtime/continuation";
import { ndjsonStream } from "@/runtime/stream";
import { sanitizeText } from "@/lib/redact";
import { hostedTicketFromTurnstile } from "@/runtime/humanCheck";
import { clientKey, DECISION_LIMIT, enterWork, INCIDENT_RUN_WINDOW_MS, leaveWork, rateLimitBody, takeToken } from "@/runtime/rateLimit";

export async function POST(request: Request) {
  const limit = takeToken(`decision:${clientKey(request)}`, DECISION_LIMIT, INCIDENT_RUN_WINDOW_MS);
  if (!limit.ok) {
    const seconds = Math.max(1, Math.ceil(limit.retryAfterMs / 1000));
    return Response.json(rateLimitBody("approval decisions", limit.retryAfterMs), { status: 429, headers: { "Retry-After": String(seconds) } });
  }
  try {
    const body = (await request.json()) as {
      continuation?: string;
      operatorNonce?: string;
      turnstileToken?: string;
      decisions?: Array<{ stepId?: string; decision?: string; note?: string }>;
    };
    if (!body.continuation || typeof body.continuation !== "string") {
      return Response.json({ error: "continuation is required" }, { status: 400 });
    }
    let payload;
    try {
      payload = await openContinuation(body.continuation);
      assertOperatorNonce(payload, typeof body.operatorNonce === "string" ? body.operatorNonce : undefined);
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : "Invalid continuation" }, { status: 400 });
    }
    try {
      const preview = await previewContinuation(payload);
      if (planHash(preview.plan) !== payload.planHash) {
        return Response.json({ error: "Plan hash mismatch: continuation does not match deterministic replay" }, { status: 400 });
      }
    } catch (error) {
      if (error instanceof PlanHashMismatchError) {
        return Response.json({ error: error.message }, { status: 400 });
      }
      return Response.json({ error: error instanceof Error ? error.message : "Continuation replay failed" }, { status: 400 });
    }
    const decisions = (body.decisions ?? []).slice(0, 8).map((item) => ({
      stepId: sanitizeText(item.stepId, 80),
      decision: item.decision === "approve" ? ("approve" as const) : ("reject" as const),
      note: sanitizeText(item.note, 280),
    }));
    if (!enterWork("runs", 4)) {
      return Response.json({ error: "Too many incident runs in flight" }, { status: 429 });
    }
    const hostedTicket = await hostedTicketFromTurnstile(request, payload.engine, body.turnstileToken);
    return ndjsonStream(async (emit) => {
      try {
        await resumeOrchestrator({ continuation: payload, decisions, hostedTicket }, { onEvent: emit });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Decision replay failed";
        emit({ event: "failed", seq: 0, patch: { error: message } });
      } finally {
        leaveWork("runs");
      }
    });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Decision failed" }, { status: 400 });
  }
}
