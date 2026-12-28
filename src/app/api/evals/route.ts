import { runEvalSuite } from "@/evals/suite";
import { clientKey, takeToken } from "@/runtime/rateLimit";

export async function POST(request: Request) {
  const limit = takeToken(`evals:${clientKey(request)}`, 6, 10 * 60_000);
  if (!limit.ok) {
    return Response.json(
      { error: "Rate limit exceeded for eval suite", retryAfterMs: limit.retryAfterMs },
      { status: 429 },
    );
  }
  const result = await runEvalSuite({ fast: false });
  return Response.json({ result });
}
