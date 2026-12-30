import { runOrchestrator } from "@/agents/orchestrator";
import { parseIngestPayload } from "@/ingest/parse";
import { jsonError, parseRunRequest } from "@/lib/request";
import { hostedTicketFromTurnstile } from "@/runtime/humanCheck";
import { clientKey, clientSession, enterWork, INCIDENT_RUN_WINDOW_MS, INGEST_LIMIT, leaveWork, rateLimitBody, takeToken } from "@/runtime/rateLimit";
import { ndjsonStream } from "@/runtime/stream";
import { DEFAULT_CHAOS } from "@/lib/types";

export async function POST(request: Request) {
  const limit = takeToken(`ingest:${clientKey(request)}`, INGEST_LIMIT, INCIDENT_RUN_WINDOW_MS);
  if (!limit.ok) {
    const seconds = Math.max(1, Math.ceil(limit.retryAfterMs / 1000));
    return Response.json(rateLimitBody("alert ingestion", limit.retryAfterMs), { status: 429, headers: { "Retry-After": String(seconds) } });
  }
  if (!enterWork("runs", 4)) {
    return Response.json({ error: "Too many incident runs in flight" }, { status: 429 });
  }
  try {
    const contentType = request.headers.get("content-type") ?? "";
    const raw = contentType.includes("application/json") ? await request.json() : await request.text();
    const envelope: Record<string, unknown> = raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : { payload: raw };
    const payload = envelope.payload ?? envelope.alert ?? raw;
    const ingested = parseIngestPayload(payload);
    const parsed = parseRunRequest({
      customAlert: ingested.alert,
      chaos: envelope.chaos ?? DEFAULT_CHAOS,
      engine: envelope.engine,
      byok: envelope.byok,
      sessionMemory: envelope.sessionMemory,
      operatorNonce: envelope.operatorNonce,
      ingestSource: ingested.source,
    });
    const hostedTicket = await hostedTicketFromTurnstile(request, parsed.engine, envelope.turnstileToken);
    return ndjsonStream(async (emit) => {
      try {
        await runOrchestrator({ ...parsed, ingestSource: ingested.source, clientKey: clientKey(request), clientSession: clientSession(request), hostedTicket }, { onEvent: emit });
      } finally {
        leaveWork("runs");
      }
    });
  } catch (error) {
    leaveWork("runs");
    return jsonError(error instanceof Error ? error.message : "Unable to ingest alert", 400);
  }
}
