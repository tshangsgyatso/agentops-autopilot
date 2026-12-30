import { sql } from "@/lib/db";
import { takeToken } from "@/runtime/rateLimit";

export const HOSTED_MODEL_CLIENT_LIMIT = 3;
export const HOSTED_MODEL_CLIENT_WINDOW_MS = 10 * 60_000;
export const HOSTED_MODEL_DAILY_CALLS = 120;
export const HOSTED_MODEL_DAILY_NEURONS = 4_000;

interface MemoryDay {
  calls: number;
  neurons: number;
}

const memory = globalThis as unknown as { __agentopsModelQuota?: Map<string, MemoryDay> };

function memoryDays(): Map<string, MemoryDay> {
  if (!memory.__agentopsModelQuota) memory.__agentopsModelQuota = new Map();
  return memory.__agentopsModelQuota;
}

export function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function resetHostedModelQuotaForTests(): void {
  memory.__agentopsModelQuota = new Map();
  clientMemory().clear();
}

export async function resetHostedModelQuotaStoreForTests(): Promise<void> {
  resetHostedModelQuotaForTests();
  try {
    await sql("delete from hosted_model_client_quota");
    await sql("delete from hosted_model_quota");
  } catch {
    // The in-memory counters are already cleared when the quota tables are unavailable.
  }
}

const clientWindows = globalThis as unknown as { __agentopsModelClientQuota?: Map<string, { windowStart: number; calls: number }> };

function clientMemory(): Map<string, { windowStart: number; calls: number }> {
  if (!clientWindows.__agentopsModelClientQuota) clientWindows.__agentopsModelClientQuota = new Map();
  return clientWindows.__agentopsModelClientQuota;
}

async function reserveClientWindow(key: string): Promise<boolean> {
  const memoryLimit = takeToken(`model:${key}`, HOSTED_MODEL_CLIENT_LIMIT, HOSTED_MODEL_CLIENT_WINDOW_MS);
  if (!memoryLimit.ok) return false;
  const windowStart = Math.floor(Date.now() / HOSTED_MODEL_CLIENT_WINDOW_MS) * HOSTED_MODEL_CLIENT_WINDOW_MS;
  try {
    await sql(
      `insert into hosted_model_client_quota (client_key, window_start, calls)
       values ($1, $2, 0)
       on conflict (client_key, window_start) do nothing`,
      [key, windowStart],
    );
    const reserved = await sql<{ calls: number }>(
      `update hosted_model_client_quota
       set calls = calls + 1
       where client_key = $1 and window_start = $2 and calls < $3
       returning calls`,
      [key, windowStart, HOSTED_MODEL_CLIENT_LIMIT],
    );
    return reserved.length > 0;
  } catch {
    const current = clientMemory().get(key);
    if (!current || current.windowStart !== windowStart) {
      clientMemory().set(key, { windowStart, calls: 1 });
      return true;
    }
    if (current.calls >= HOSTED_MODEL_CLIENT_LIMIT) return false;
    current.calls += 1;
    return true;
  }
}

export async function reserveHostedModelCall(client: string, session?: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const keys = [`ip:${client || "local"}`];
  if (session) keys.push(`session:${session}`);
  for (const key of keys) {
    const allowed = await reserveClientWindow(key);
    if (!allowed) return { ok: false, reason: "per-visitor hosted model limit reached" };
  }
  const day = utcDay();
  try {
    await sql(
      "insert into hosted_model_quota (day, calls, neurons) values ($1, 0, 0) on conflict (day) do nothing",
      [day],
    );
    const reserved = await sql<{ calls: number }>(
      `update hosted_model_quota
       set calls = calls + 1
       where day = $1 and calls < $2 and neurons < $3
       returning calls`,
      [day, HOSTED_MODEL_DAILY_CALLS, HOSTED_MODEL_DAILY_NEURONS],
    );
    if (reserved.length === 0) {
      return { ok: false, reason: "shared hosted model daily quota reached" };
    }
    return { ok: true };
  } catch {
    const current = memoryDays().get(day) ?? { calls: 0, neurons: 0 };
    if (current.calls >= HOSTED_MODEL_DAILY_CALLS || current.neurons >= HOSTED_MODEL_DAILY_NEURONS) {
      return { ok: false, reason: "shared hosted model daily quota reached" };
    }
    current.calls += 1;
    memoryDays().set(day, current);
    return { ok: true };
  }
}

export async function recordHostedModelNeurons(neurons: number): Promise<void> {
  if (!Number.isFinite(neurons) || neurons <= 0) return;
  const day = utcDay();
  try {
    await sql(
      "update hosted_model_quota set neurons = neurons + $2 where day = $1",
      [day, neurons],
    );
  } catch {
    const current = memoryDays().get(day) ?? { calls: 0, neurons: 0 };
    current.neurons += neurons;
    memoryDays().set(day, current);
  }
}
