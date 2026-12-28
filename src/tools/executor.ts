import { applyChaos, ToolFaultError } from "@/chaos/injector";
import { createId } from "@/lib/ids";
import { sleep, withTimeout } from "@/lib/sleep";
import type {
  ChaosFlags,
  ProductionTwin,
  TimingProfile,
  ToolCallRecord,
  ToolName,
  TraceEvent,
} from "@/lib/types";
import { CircuitBreakerRegistry } from "@/tools/circuitBreaker";
import { runTool } from "@/tools/implementations";
import { validateToolArgs } from "@/tools/schemas";

export interface ExecutorHooks {
  onTrace: (event: Omit<TraceEvent, "id" | "seq" | "ts" | "state">) => void;
}

export interface ToolExecutorOptions {
  twin: ProductionTwin;
  chaos: ChaosFlags;
  timing: TimingProfile;
  hooks: ExecutorHooks;
}

export class ToolExecutor {
  private readonly breakers: CircuitBreakerRegistry;

  constructor(private readonly options: ToolExecutorOptions) {
    this.breakers = new CircuitBreakerRegistry(3, options.timing.circuitOpenMs);
  }

  async execute(tool: ToolName, args: Record<string, unknown>): Promise<ToolCallRecord> {
    const started = Date.now();
    const attempts: ToolCallRecord["attempts"] = [];
    const validationError = validateToolArgs(tool, args);
    if (validationError) {
      return this.finish(tool, args, started, attempts, false, false, false, "CLOSED", null, validationError);
    }

    const breaker = this.breakers.get(tool);
    if (!breaker.canExecute()) {
      this.options.hooks.onTrace({
        node: "tool-executor",
        kind: "circuit",
        title: `${tool} circuit OPEN — using fallback`,
        meta: { tool, circuitState: "OPEN" },
      });
      const fallback = await this.fallback(tool, args);
      return this.finish(tool, args, started, attempts, fallback.ok, true, fallback.partial, "OPEN", fallback.output, fallback.error);
    }

    let lastError = "unknown tool failure";
    for (let attempt = 1; attempt <= this.options.timing.maxAttempts; attempt += 1) {
      const attemptStarted = Date.now();
      this.options.hooks.onTrace({
        node: "tool-executor",
        kind: attempt === 1 ? "tool_call" : "tool_retry",
        title: `${tool} attempt ${attempt}`,
        input: { tool, args, attempt, circuitState: breaker.snapshot() },
      });

      try {
        const { chaos, output } = await withTimeout(
          (async () => {
            const chaosResult = await applyChaos({
              flags: this.options.chaos,
              hangMs: this.options.timing.hangMs,
              attempt,
              tool,
            });
            const toolOutput = await runTool(tool, args, {
              twin: this.options.twin,
              partial: chaosResult.partial,
            });
            return { chaos: chaosResult, output: toolOutput };
          })(),
          this.options.timing.toolTimeoutMs,
          tool,
        );
        const latencyMs = Date.now() - attemptStarted;
        attempts.push({ attempt, ok: true, latencyMs });
        breaker.recordSuccess();
        const recovered = attempts.some((item) => !item.ok);
        this.options.hooks.onTrace({
          node: "tool-executor",
          kind: "tool_result",
          title: `${tool} succeeded on attempt ${attempt}`,
          latencyMs,
          output,
          meta: { recovered, partial: chaos.partial, circuitState: breaker.snapshot() },
        });
        return this.finish(
          tool,
          args,
          started,
          attempts,
          true,
          recovered,
          chaos.partial,
          breaker.snapshot(),
          output,
        );
      } catch (error) {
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
        this.options.hooks.onTrace({
          node: "tool-executor",
          kind: "error",
          title: `${tool} attempt ${attempt} failed: ${message}`,
          latencyMs,
          meta: { injectedFault, circuitState },
        });
        if (circuitState === "OPEN") {
          this.options.hooks.onTrace({
            node: "tool-executor",
            kind: "circuit",
            title: `${tool} circuit tripped OPEN after repeated failures`,
            meta: { tool, circuitState },
          });
          break;
        }
        if (attempt < this.options.timing.maxAttempts) {
          const backoff = this.options.timing.backoffBaseMs * 2 ** (attempt - 1);
          const jitter = Math.floor(Math.random() * this.options.timing.backoffBaseMs);
          await sleep(backoff + jitter);
        }
      }
    }

    const fallback = await this.fallback(tool, args);
    this.options.hooks.onTrace({
      node: "tool-executor",
      kind: "tool_fallback",
      title: `${tool} exhausted retries — fallback ${fallback.ok ? "recovered evidence" : "failed"}`,
      output: fallback.output,
      meta: { error: lastError },
    });
    return this.finish(
      tool,
      args,
      started,
      attempts,
      fallback.ok,
      fallback.ok,
      fallback.partial,
      breaker.snapshot(),
      fallback.output,
      fallback.ok ? undefined : lastError,
    );
  }

  private async fallback(
    tool: ToolName,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; output: unknown; partial: boolean; error?: string }> {
    try {
      if (tool === "query_logs") {
        const metrics = await runTool("query_metrics", { service: args.service }, { twin: this.options.twin, partial: true });
        return {
          ok: true,
          partial: true,
          output: {
            fallback: "metrics_proxy_for_logs",
            note: "Log query unavailable; metrics used as degraded evidence.",
            metrics,
          },
        };
      }
      if (tool === "query_metrics") {
        const logs = await runTool("query_logs", { service: args.service, limit: 5 }, { twin: this.options.twin, partial: true });
        return {
          ok: true,
          partial: true,
          output: {
            fallback: "logs_proxy_for_metrics",
            note: "Metrics query unavailable; recent error logs used as degraded evidence.",
            logs,
          },
        };
      }
      const output = await runTool(tool, args, { twin: this.options.twin, partial: true });
      return { ok: true, partial: true, output };
    } catch (error) {
      return {
        ok: false,
        partial: true,
        output: null,
        error: error instanceof Error ? error.message : String(error),
      };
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
    circuitState: ToolCallRecord["circuitState"],
    output: unknown,
    error?: string,
  ): ToolCallRecord {
    return {
      id: createId("tool"),
      tool,
      args,
      ok,
      latencyMs: Date.now() - started,
      attempts,
      recovered,
      fallbackUsed: recovered && attempts.every((item) => !item.ok),
      circuitState,
      partial,
      output,
      error,
    };
  }
}
