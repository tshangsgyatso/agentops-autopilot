import type { ChaosFlags, ToolName } from "@/lib/types";
import { sleep } from "@/lib/sleep";

export class ToolFaultError extends Error {
  constructor(
    message: string,
    readonly code: "TIMEOUT" | "RATE_LIMIT" | "OUTAGE" | "PARTIAL",
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ToolFaultError";
  }
}

export interface ChaosContext {
  flags: ChaosFlags;
  hangMs: number;
  attempt: number;
  tool: ToolName;
  callIndex: number;
  signal?: AbortSignal;
}

export async function applyChaos(ctx: ChaosContext): Promise<{ partial: boolean }> {
  if (ctx.flags.injectSustainedOutage && ctx.tool === "query_metrics") {
    throw new ToolFaultError(`${ctx.tool} sustained simulated outage`, "OUTAGE", 20);
  }
  if (ctx.flags.injectToolTimeout && ctx.attempt === 1 && ctx.callIndex === 1) {
    await sleep(ctx.hangMs, ctx.signal);
  }
  if (ctx.flags.injectRateLimit && !ctx.flags.injectSustainedOutage && ctx.callIndex === 1 && ctx.attempt <= 3) {
    throw new ToolFaultError(`${ctx.tool} received HTTP 429 from simulated telemetry gateway`, "RATE_LIMIT", 25 * ctx.attempt);
  }
  const partial = ctx.flags.injectPartialTelemetryLoss && (ctx.tool === "query_logs" || ctx.tool === "query_metrics");
  return { partial };
}

export function truncateForPartialLoss<T>(items: T[], partial: boolean): { items: T[]; partial: boolean } {
  if (!partial) return { items, partial: false };
  if (items.length <= 1) return { items, partial: true };
  return { items: items.slice(0, Math.max(1, Math.floor(items.length / 3))), partial: true };
}
