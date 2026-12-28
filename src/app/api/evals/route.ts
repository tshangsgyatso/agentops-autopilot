import { runEvalSuite } from "@/evals/suite";
import { clientKey, EVAL_LIMIT, INCIDENT_RUN_WINDOW_MS, rateLimitBody, takeToken } from "@/runtime/rateLimit";
import { ndjsonStream } from "@/runtime/stream";

export async function POST(request: Request) {
  const limit = takeToken(`evals:${clientKey(request)}`, EVAL_LIMIT, INCIDENT_RUN_WINDOW_MS);
  if (!limit.ok) {
    const seconds = Math.max(1, Math.ceil(limit.retryAfterMs / 1000));
    return Response.json(rateLimitBody("eval suite", limit.retryAfterMs), { status: 429, headers: { "Retry-After": String(seconds) } });
  }
  return ndjsonStream(async (emit) => {
    emit({ event: "eval_started", seq: 1, patch: { engineLabel: "Built-in Engine (deterministic, no external LLM call)" } });
    const result = await runEvalSuite({ heldOut: true, limit: 50, fast: true });
    emit({ event: "eval_completed", seq: 2, patch: { result } });
  });
}
