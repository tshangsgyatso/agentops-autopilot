import type { MetricDelta, ToolCallRecord, VerificationResult } from "@/lib/types";
import type { ToolExecutor } from "@/tools/executor";

const SLO = { errorRate: 0.02, p99: 500, saturation: 0.85 };

export async function verifyWithTools(
  blastRadius: string[],
  before: ToolCallRecord[],
  executor: ToolExecutor,
): Promise<VerificationResult & { toolCalls: ToolCallRecord[] }> {
  const checks: MetricDelta[] = [];
  const toolCalls: ToolCallRecord[] = [];
  for (const service of blastRadius) {
    const call = await executor.execute("query_metrics", { service }, `Verifier re-query of simulated metrics for ${service}`);
    toolCalls.push(call);
    const health = ((call.output as { health?: Array<{ service: string; errorRate: number; p99LatencyMs: number; saturation: number; memory?: number; disk?: number }> })?.health ?? [])
      .find((item) => item.service === service);
    const prior = beforeHealth(before, service);
    if (!health) {
      checks.push({ service, metric: "error_rate", before: prior.errorRate, after: 1, delta: 1, threshold: SLO.errorRate, pass: false });
      continue;
    }
    checks.push(delta(service, "error_rate", prior.errorRate, health.errorRate, SLO.errorRate));
    checks.push(delta(service, "p99_latency_ms", prior.p99, health.p99LatencyMs, SLO.p99));
    checks.push(delta(service, "saturation", prior.saturation, health.saturation, SLO.saturation));
    if (health.memory != null) checks.push(delta(service, "memory", prior.memory, health.memory, 0.9));
    if (health.disk != null) checks.push(delta(service, "disk", prior.disk, health.disk, 0.9));
  }
  const recovered = checks.length > 0 && checks.every((item) => item.pass);
  return {
    recovered,
    checks,
    toolCalls,
    summary: recovered
      ? "All blast-radius services recovered to SLO on re-queried simulated telemetry."
      : "One or more blast-radius services remain outside SLO after remediation.",
  };
}

function beforeHealth(calls: ToolCallRecord[], service: string) {
  for (const call of calls) {
    const health = (call.output as { health?: Array<{ service: string; errorRate: number; p99LatencyMs: number; saturation: number; memory?: number; disk?: number }> } | null)?.health;
    const hit = health?.find((item) => item.service === service);
    if (hit) return { errorRate: hit.errorRate, p99: hit.p99LatencyMs, saturation: hit.saturation, memory: hit.memory ?? 0.4, disk: hit.disk ?? 0.4 };
  }
  return { errorRate: 0.1, p99: 1000, saturation: 0.9, memory: 0.95, disk: 0.95 };
}

function delta(service: string, metric: string, before: number, after: number, threshold: number): MetricDelta {
  return {
    service,
    metric,
    before: Number(before.toFixed(4)),
    after: Number(after.toFixed(4)),
    delta: Number((after - before).toFixed(4)),
    threshold,
    pass: after <= threshold,
  };
}
