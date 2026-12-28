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
