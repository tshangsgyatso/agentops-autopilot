import { jsonError, parseRunRequest } from "@/lib/request";
import { clientKey, takeToken } from "@/runtime/rateLimit";
import { launchRun } from "@/runtime/runs";

export async function POST(request: Request) {
  const limit = takeToken(`runs:${clientKey(request)}`, 30, 10 * 60_000);
  if (!limit.ok) {
    return Response.json(
      { error: "Rate limit exceeded for incident runs", retryAfterMs: limit.retryAfterMs },
      { status: 429, headers: { "Retry-After": String(Math.ceil(limit.retryAfterMs / 1000)) } },
    );
  }

  try {
    const body = await request.json();
    const parsed = parseRunRequest(body);
    const snapshot = await launchRun(parsed);
    return Response.json({ run: snapshot });
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "Unable to start run", 400);
  }
}
