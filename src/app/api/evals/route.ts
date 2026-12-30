import { runEvalSuite } from "@/evals/suite";
import { clientKey, enterWork, EVAL_LIMIT, INCIDENT_RUN_WINDOW_MS, leaveWork, rateLimitBody, takeToken } from "@/runtime/rateLimit";
import { ndjsonStream } from "@/runtime/stream";

export async function POST(request: Request) {
  const limit = takeToken(`evals:${clientKey(request)}`, EVAL_LIMIT, INCIDENT_RUN_WINDOW_MS);
  if (!limit.ok) {
    const seconds = Math.max(1, Math.ceil(limit.retryAfterMs / 1000));
    return Response.json(rateLimitBody("eval suite", limit.retryAfterMs), { status: 429, headers: { "Retry-After": String(seconds) } });
  }
  if (!enterWork("evals", 1)) {
    return Response.json({ error: "An eval suite is already running" }, { status: 429 });
  }
  return ndjsonStream(async (emit) => {
    try {
      emit({ event: "eval_started", seq: 1, patch: { engineLabel: "Built-in Engine (deterministic, no external LLM call)" } });
      const result = await runEvalSuite({ heldOut: true, limit: 50, fast: true });
      emit({ event: "eval_completed", seq: 2, patch: { result } });
    } finally {
      leaveWork("evals");
    }
  });
}
