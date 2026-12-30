import { runOrchestrator } from "@/agents/orchestrator";
import { jsonError, parseRunRequest } from "@/lib/request";
import { hostedTicketFromTurnstile } from "@/runtime/humanCheck";
import { clientKey, clientSession, enterWork, INCIDENT_RUN_LIMIT, INCIDENT_RUN_WINDOW_MS, leaveWork, rateLimitBody, takeToken } from "@/runtime/rateLimit";
import { ndjsonStream } from "@/runtime/stream";

export async function POST(request: Request) {
  const limit = takeToken(`runs:${clientKey(request)}`, INCIDENT_RUN_LIMIT, INCIDENT_RUN_WINDOW_MS);
  if (!limit.ok) {
    const seconds = Math.max(1, Math.ceil(limit.retryAfterMs / 1000));
    return Response.json(rateLimitBody("incident runs", limit.retryAfterMs), { status: 429, headers: { "Retry-After": String(seconds) } });
  }
  if (!enterWork("runs", 4)) {
    return Response.json({ error: "Too many incident runs in flight" }, { status: 429 });
  }
  try {
    const body = await request.json();
    const parsed = parseRunRequest(body);
    const hostedTicket = await hostedTicketFromTurnstile(request, parsed.engine, (body as { turnstileToken?: unknown }).turnstileToken);
    return ndjsonStream(async (emit) => {
      try {
        await runOrchestrator({ ...parsed, clientKey: clientKey(request), clientSession: clientSession(request), hostedTicket }, { onEvent: emit });
      } finally {
        leaveWork("runs");
      }
    });
  } catch (error) {
    leaveWork("runs");
    return jsonError(error instanceof Error ? error.message : "Unable to start run", 400);
  }
}
