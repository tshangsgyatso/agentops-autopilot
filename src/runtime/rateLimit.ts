interface Bucket {
  count: number;
  resetAt: number;
}

const globalBuckets = globalThis as unknown as { __agentopsRate?: Map<string, Bucket> };

function buckets(): Map<string, Bucket> {
  if (!globalBuckets.__agentopsRate) globalBuckets.__agentopsRate = new Map();
  return globalBuckets.__agentopsRate;
}

export function clientKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("x-real-ip") || "local";
}

export function clientSession(request: Request): string | undefined {
  const session = request.headers.get("x-agentops-session")?.trim() ?? "";
  return /^[a-zA-Z0-9_-]{8,80}$/.test(session) ? session : undefined;
}

const inflight = { runs: 0, evals: 0 };

export function enterWork(kind: "runs" | "evals", max: number): boolean {
  if (inflight[kind] >= max) return false;
  inflight[kind] += 1;
  return true;
}

export function leaveWork(kind: "runs" | "evals"): void {
  inflight[kind] = Math.max(0, inflight[kind] - 1);
}

/** Enough for 20 sequential demo runs, approvals, webhook pastes, and a later judge pass. */
export const INCIDENT_RUN_LIMIT = 80;
export const INCIDENT_RUN_WINDOW_MS = 10 * 60_000;
export const DECISION_LIMIT = 80;
export const INGEST_LIMIT = 80;
export const EVAL_LIMIT = 6;

export function rateLimitBody(kind: string, retryAfterMs: number): { error: string; retryAfterMs: number } {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return {
    error: `Rate limit exceeded for ${kind}. Retry after ${seconds} seconds.`,
    retryAfterMs,
  };
}

export function takeToken(key: string, limit: number, windowMs: number): { ok: boolean; remaining: number; retryAfterMs: number } {
  const now = Date.now();
  const map = buckets();
  const current = map.get(key);
  if (!current || current.resetAt <= now) {
    map.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true, remaining: limit - 1, retryAfterMs: windowMs };
  }
  if (current.count >= limit) {
    return { ok: false, remaining: 0, retryAfterMs: current.resetAt - now };
  }
  current.count += 1;
  return { ok: true, remaining: limit - current.count, retryAfterMs: current.resetAt - now };
}

export function resetRateLimitForTests(): void {
  globalBuckets.__agentopsRate = new Map();
}
