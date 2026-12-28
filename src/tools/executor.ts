import { applyChaos, ToolFaultError } from "@/chaos/injector";
import { sleep } from "@/lib/sleep";
import type {
  BreakerSnapshot,
  ChaosFlags,
  CircuitState,
  MemoryRecord,
  TimingProfile,
  ToolCallRecord,
  ToolName,
  TraceEvent,
} from "@/lib/types";
import { IdFactory, SeededRng } from "@/lib/prng";
import type { DigitalTwin } from "@/sim/twin";
import { CircuitBreakerRegistry } from "@/tools/circuitBreaker";
import { runTool } from "@/tools/implementations";
import { validateToolArgs } from "@/tools/schemas";

export interface ExecutorHooks {
  onTrace: (event: Omit<TraceEvent, "id" | "seq" | "ts" | "state">) => void;
}

export class ToolExecutor {
  private readonly breakers: CircuitBreakerRegistry;
  private readonly ids: IdFactory;
  private callIndex = 0;

  constructor(
    private readonly options: {
      twin: DigitalTwin;
      memory: MemoryRecord[];
      chaos: ChaosFlags;
      timing: TimingProfile;
      rng: SeededRng;
      ids: IdFactory;
      hooks: ExecutorHooks;
    },
  ) {
    this.breakers = new CircuitBreakerRegistry(3, options.timing.circuitOpenMs);
    this.ids = options.ids;
  }

  breakerSnapshots(): BreakerSnapshot[] {
    return this.breakers.snapshots().map((item) => ({
      tool: item.tool as ToolName,
      state: item.state,
      failures: item.failures,
    }));
  }

  async execute(tool: ToolName, args: Record<string, unknown>, reason?: string): Promise<ToolCallRecord> {
    this.callIndex += 1;
    const started = Date.now();
    const attempts: ToolCallRecord["attempts"] = [];
    const validationError = validateToolArgs(tool, args);
    if (validationError) {
      return this.finish(tool, args, started, attempts, false, false, false, false, "CLOSED", null, validationError, reason);
    }

    const breaker = this.breakers.get(tool);
    if (!breaker.canExecute()) {
      const recovered = await this.probeHalfOpen(tool, args, breaker, attempts, reason);
      if (recovered) return recovered;
      this.options.hooks.onTrace({
        node: "tool-executor",
        kind: "circuit",
        title: `${tool} circuit OPEN — degraded fallback`,
        meta: { tool, circuitState: breaker.snapshot(), failures: breaker.failures, from: "OPEN", before: "OPEN" },
      });
      const fallback = await this.fallback(tool, args);
      return this.finish(tool, args, started, attempts, fallback.ok, false, fallback.partial, true, breaker.snapshot(), fallback.output, fallback.error, reason);
    }

    let lastError = "unknown tool failure";
    for (let attempt = 1; attempt <= this.options.timing.maxAttempts; attempt += 1) {
      const attemptStarted = Date.now();
      const controller = new AbortController();
      this.options.hooks.onTrace({
        node: "tool-executor",
        kind: attempt === 1 ? "tool_call" : "tool_retry",
        title: `${tool} attempt ${attempt}${reason ? ` · ${reason}` : ""}`,
        input: { tool, args, attempt, reason, circuitState: breaker.snapshot() },
      });

      try {
        const output = await this.withAbortTimeout(controller, async () => {
          const chaos = await applyChaos({
            flags: this.options.chaos,
            hangMs: this.options.timing.hangMs,
            attempt,
            tool,
            callIndex: this.callIndex,
            signal: controller.signal,
          });
          return runTool(tool, args, { twin: this.options.twin, memory: this.options.memory, partial: chaos.partial });
        });
        const latencyMs = Date.now() - attemptStarted;
        attempts.push({ attempt, ok: true, latencyMs });
        breaker.recordSuccess();
        this.emitTransitions(tool, breaker);
        const recovered = attempts.some((item) => !item.ok);
        const partial = Boolean((output as { partial?: boolean }).partial);
        this.options.hooks.onTrace({
          node: "tool-executor",
          kind: "tool_result",
          title: `${tool} succeeded on attempt ${attempt}`,
          latencyMs,
          output,
          meta: { recovered, partial, circuitState: breaker.snapshot() },
        });
        return this.finish(tool, args, started, attempts, true, recovered, partial, partial, breaker.snapshot(), output, undefined, reason);
      } catch (error) {
        controller.abort();
        const latencyMs = Date.now() - attemptStarted;
        const message = error instanceof Error ? error.message : String(error);
        lastError = message;
        const injectedFault =
          error instanceof ToolFaultError
            ? error.code
            : error instanceof Error && error.name === "TimeoutError"
              ? "TIMEOUT"
              : undefined;
        attempts.push({ attempt, ok: false, latencyMs, error: message, injectedFault });
        const circuitState = breaker.recordFailure();
        this.emitTransitions(tool, breaker);
        this.options.hooks.onTrace({
          node: "tool-executor",
          kind: "error",
          title: `${tool} attempt ${attempt} failed: ${message}`,
          latencyMs,
          meta: { injectedFault, circuitState, failures: breaker.failures },
        });
        if (circuitState === "OPEN") break;
        if (attempt < this.options.timing.maxAttempts) {
          const retryAfter = error instanceof ToolFaultError ? error.retryAfterMs ?? 0 : 0;
          const backoff = this.options.timing.backoffBaseMs * 2 ** (attempt - 1);
          const jitter = this.options.rng.jitter(0, this.options.timing.backoffBaseMs);
          await sleep(Math.max(retryAfter, backoff + jitter));
        }
      }
    }

    if (!this.options.chaos.injectSustainedOutage && breaker.snapshot() !== "CLOSED") {
      const recovered = await this.probeHalfOpen(tool, args, breaker, attempts, reason);
      if (recovered) return recovered;
    }

    const fallback = await this.fallback(tool, args);
    this.options.hooks.onTrace({
      node: "tool-executor",
      kind: "tool_fallback",
      title: `${tool} exhausted retries — degraded fallback ${fallback.ok ? "returned" : "failed"}`,
      output: fallback.output,
      meta: { error: lastError, degraded: true },
    });
    return this.finish(
      tool,
      args,
      started,
      attempts,
      fallback.ok,
      fallback.ok,
      true,
      true,
      breaker.snapshot(),
      fallback.output,
      fallback.ok ? undefined : lastError,
      reason,
    );
  }

  private async probeHalfOpen(
    tool: ToolName,
    args: Record<string, unknown>,
    breaker: { canExecute: () => boolean; snapshot: () => string; recordSuccess: () => string; recordFailure: () => string; transitions: Array<{ from: string; to: string }>; failures: number },
    attempts: ToolCallRecord["attempts"],
    reason?: string,
  ): Promise<ToolCallRecord | null> {
    if (this.options.chaos.injectSustainedOutage) return null;
    const waitBudgetMs = this.options.timing.circuitOpenMs + 40;
    const waitStarted = Date.now();
    while (!breaker.canExecute() && Date.now() - waitStarted < waitBudgetMs) {
      await sleep(Math.min(20, Math.max(5, this.options.timing.circuitOpenMs)));
    }
    if (!breaker.canExecute()) return null;
    const attempt = attempts.length + 1;
    const attemptStarted = Date.now();
    this.options.hooks.onTrace({
      node: "tool-executor",
      kind: "tool_retry",
      title: `${tool} half-open probe ${attempt}${reason ? ` · ${reason}` : ""}`,
      input: { tool, args, attempt, circuitState: breaker.snapshot() },
    });
    try {
      const output = await runTool(tool, args, { twin: this.options.twin, memory: this.options.memory, partial: false });
      breaker.recordSuccess();
      this.emitTransitions(tool, breaker);
      attempts.push({ attempt, ok: true, latencyMs: Date.now() - attemptStarted });
      this.options.hooks.onTrace({
        node: "tool-executor",
        kind: "tool_result",
        title: `${tool} recovered on half-open probe`,
        latencyMs: Date.now() - attemptStarted,
        output,
        meta: { recovered: true, circuitState: breaker.snapshot() },
      });
      return this.finish(tool, args, attemptStarted, attempts, true, true, false, false, breaker.snapshot() as CircuitState, output, undefined, reason);
    } catch (error) {
      breaker.recordFailure();
      this.emitTransitions(tool, breaker);
      attempts.push({
        attempt,
        ok: false,
        latencyMs: Date.now() - attemptStarted,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  private readonly emittedTransitions = new Map<string, number>();

  private emitTransitions(tool: ToolName, breaker: { snapshot: () => string; transitions: Array<{ from: string; to: string }>; failures: number }) {
    const seen = this.emittedTransitions.get(tool) ?? 0;
    const fresh = breaker.transitions.slice(seen);
    this.emittedTransitions.set(tool, breaker.transitions.length);
    for (const transition of fresh) {
      if (transition.from === transition.to) continue;
      this.options.hooks.onTrace({
        node: "tool-executor",
        kind: "circuit",
        title: `${tool} circuit ${transition.from} -> ${transition.to}`,
        meta: { tool, from: transition.from, to: transition.to, failures: breaker.failures, before: transition.from },
      });
    }
  }

  private async withAbortTimeout<T>(controller: AbortController, work: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        const error = new Error(`tool timed out after ${this.options.timing.toolTimeoutMs}ms`);
        error.name = "TimeoutError";
        reject(error);
      }, this.options.timing.toolTimeoutMs);
    });
    try {
      return await Promise.race([work(), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async fallback(tool: ToolName, args: Record<string, unknown>) {
    try {
      if (tool === "query_logs") {
        const metrics = await runTool("query_metrics", { service: String(args.service ?? "") }, { twin: this.options.twin, memory: this.options.memory, partial: true });
        return {
          ok: true,
          partial: true,
          output: { simulated: true, degraded: true, evidenceQuality: 0.35, fallback: "metrics_proxy_for_logs", metrics },
        };
      }
      if (tool === "query_metrics") {
        const logs = await runTool("query_logs", { service: String(args.service ?? ""), limit: 5 }, { twin: this.options.twin, memory: this.options.memory, partial: true });
        return {
          ok: true,
          partial: true,
          output: { simulated: true, degraded: true, evidenceQuality: 0.35, fallback: "logs_proxy_for_metrics", logs },
        };
      }
      const output = await runTool(tool, args, { twin: this.options.twin, memory: this.options.memory, partial: true });
      return { ok: true, partial: true, output: { ...(output as object), degraded: true, evidenceQuality: 0.4 } };
    } catch (error) {
      return { ok: false, partial: true, output: null, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private finish(
    tool: ToolName,
    args: Record<string, unknown>,
    started: number,
    attempts: ToolCallRecord["attempts"],
    ok: boolean,
    recovered: boolean,
    partial: boolean,
    degraded: boolean,
    circuitState: ToolCallRecord["circuitState"],
    output: unknown,
    error?: string,
    reason?: string,
  ): ToolCallRecord {
    return {
      id: this.ids.next("tool"),
      tool,
      args,
      ok,
      latencyMs: Date.now() - started,
      attempts,
      recovered,
      fallbackUsed: degraded && attempts.length > 0 && attempts.every((item) => !item.ok),
      circuitState,
      partial,
      degraded,
      output,
      error,
      reason,
    };
  }
}
