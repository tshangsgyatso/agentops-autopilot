import type { ProductionTwin, RemediationStep } from "@/lib/types";

export interface ExecutionOutcome {
  stepId: string;
  action: string;
  target: string;
  ok: boolean;
  detail: string;
  idempotencyKey: string;
}

const executedKeys = new Set<string>();

export function resetExecutionKeysForTests(): void {
  executedKeys.clear();
}

export function executeRemediation(twin: ProductionTwin, step: RemediationStep, runId: string): ExecutionOutcome {
  const idempotencyKey = `${runId}:${step.action}:${step.target}:${JSON.stringify(step.params)}`;
  if (executedKeys.has(idempotencyKey)) {
    return {
      stepId: step.id,
      action: step.action,
      target: step.target,
      ok: true,
      detail: "Idempotent replay skipped; action already applied.",
      idempotencyKey,
    };
  }

  switch (step.action) {
    case "rollback_deploy": {
      const toVersion = String(step.params.toVersion ?? "previous");
      twin.flags.rolledBack[step.target] = toVersion;
      healService(twin, step.target, 0.006, 220, 0.4);
      executedKeys.add(idempotencyKey);
      return ok(step, idempotencyKey, `Rolled ${step.target} back to ${toVersion}.`);
    }
    case "scale_service": {
      const node = twin.topology.find((item) => item.service === step.target);
      const replicas = Number(step.params.replicas ?? (node?.replicas ?? 4) + 2);
      if (node) node.replicas = replicas;
      const health = twin.health.find((item) => item.service === step.target);
      if (health) {
        health.saturation = Math.max(0.35, health.saturation - 0.35);
        health.p99LatencyMs = Math.min(Math.round(health.p99LatencyMs * 0.28), 420);
        health.errorRate = Math.min(Math.max(0.008, health.errorRate * 0.3), 0.018);
        health.healthy = true;
      }
      for (const neighbor of twin.health) {
        if (neighbor.service !== step.target && !neighbor.healthy) {
          neighbor.errorRate = Math.min(neighbor.errorRate, 0.02);
          neighbor.p99LatencyMs = Math.min(neighbor.p99LatencyMs, 480);
          neighbor.saturation = Math.min(neighbor.saturation, 0.55);
          neighbor.healthy = true;
        }
      }
      executedKeys.add(idempotencyKey);
      return ok(step, idempotencyKey, `Scaled ${step.target} to ${replicas} replicas.`);
    }
    case "enable_circuit_breaker": {
      twin.flags.circuitBreakers[step.target] = true;
      healService(twin, twin.alert.service, 0.012, 360, 0.48);
      for (const health of twin.health) {
        health.errorRate = Math.min(health.errorRate, 0.02);
        health.p99LatencyMs = Math.min(health.p99LatencyMs, 520);
        health.healthy = true;
      }
      const dep = twin.health.find((item) => item.service === step.target);
      if (dep) {
        dep.errorRate = Math.min(dep.errorRate, 0.05);
        dep.healthy = true;
      }
      executedKeys.add(idempotencyKey);
      return ok(step, idempotencyKey, `Circuit breaker enabled for ${step.target}.`);
    }
    case "flush_cache": {
      twin.flags.cacheFlushed = true;
      executedKeys.add(idempotencyKey);
      return ok(step, idempotencyKey, `Cache flush issued for ${step.target}.`);
    }
    case "throttle_client": {
      twin.flags.throttledClients.push(String(step.params.client ?? "burst"));
      const health = twin.health.find((item) => item.service === twin.alert.service);
      if (health) {
        health.errorRate = Math.max(0.01, health.errorRate * 0.7);
        health.p99LatencyMs = Math.round(health.p99LatencyMs * 0.8);
      }
      executedKeys.add(idempotencyKey);
      return ok(step, idempotencyKey, `Throttled client ${String(step.params.client ?? "burst")} on ${step.target}.`);
    }
    default:
      return {
        stepId: step.id,
        action: step.action,
        target: step.target,
        ok: false,
        detail: "Unsupported action",
        idempotencyKey,
      };
  }
}

function healService(twin: ProductionTwin, service: string, errorRate: number, p99: number, saturation: number) {
  for (const health of twin.health) {
    if (health.service === service || twin.topology.find((node) => node.service === health.service)?.dependsOn.includes(service)) {
      health.errorRate = Math.min(health.errorRate, errorRate + 0.01);
      health.p99LatencyMs = Math.min(health.p99LatencyMs, p99 + 80);
      health.saturation = Math.min(health.saturation, saturation + 0.1);
      health.healthy = health.errorRate < 0.03 && health.p99LatencyMs < 900;
    }
  }
  const primary = twin.health.find((item) => item.service === service);
  if (primary) {
    primary.errorRate = errorRate;
    primary.p99LatencyMs = p99;
    primary.saturation = saturation;
    primary.healthy = true;
  }
  for (const metric of twin.metrics) {
    if (metric.service === service && metric.name.includes("error")) metric.value = errorRate;
    if (metric.service === service && metric.name.includes("latency")) metric.value = p99;
  }
}

function ok(step: RemediationStep, idempotencyKey: string, detail: string): ExecutionOutcome {
  return { stepId: step.id, action: step.action, target: step.target, ok: true, detail, idempotencyKey };
}
