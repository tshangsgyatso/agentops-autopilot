import { tokenize } from "@/lib/sleep";
import type { AlertPayload, ProductionTwin } from "@/lib/types";
import { buildAuthTwin } from "@/scenarios/authMemoryLeak";
import { buildCheckoutTwin } from "@/scenarios/checkoutCanary";
import { buildPaymentTwin } from "@/scenarios/payment429";
import { buildRedisTwin } from "@/scenarios/redisStampede";

export type CustomFamily = "checkout" | "redis" | "payment" | "auth" | "generic";

export function classifyCustomAlert(alert: AlertPayload): CustomFamily {
  const text = tokenize(`${alert.title} ${alert.service} ${alert.summary} ${JSON.stringify(alert.labels ?? {})}`).join(" ");
  if (/(redis|cache|stampede|postgres|catalog)/.test(text)) return "redis";
  if (/(429|rate limit|payment|processor|card)/.test(text)) return "payment";
  if (/(memory|heap|oom|leak|auth)/.test(text)) return "auth";
  if (/(canary|deploy|checkout|5xx|rollback)/.test(text)) return "checkout";
  return "generic";
}

export function buildCustomTwin(alert: AlertPayload): ProductionTwin {
  const family = classifyCustomAlert(alert);
  const base =
    family === "redis"
      ? buildRedisTwin()
      : family === "payment"
        ? buildPaymentTwin()
        : family === "auth"
          ? buildAuthTwin()
          : family === "checkout"
            ? buildCheckoutTwin()
            : buildGenericTwin(alert);

  return {
    ...base,
    scenarioId: "custom",
    alert: {
      ...base.alert,
      ...alert,
      service: alert.service || base.alert.service,
      title: alert.title || base.alert.title,
      summary: alert.summary || base.alert.summary,
    },
  };
}

function buildGenericTwin(alert: AlertPayload): ProductionTwin {
  const service = alert.service || "unknown-service";
  const errorRate = alert.errorRate ?? 0.05;
  const p99 = alert.p99LatencyMs ?? 800;
  return {
    scenarioId: "custom",
    clockIso: new Date().toISOString(),
    alert,
    logs: [
      {
        id: "log_custom_1",
        ts: new Date().toISOString(),
        service,
        level: errorRate > 0.05 ? "error" : "warn",
        message: `${service} elevated errors: ${alert.summary}`,
        signature: "custom.alert",
      },
    ],
    metrics: [
      { name: "http_error_rate", service, value: errorRate, unit: "ratio", baseline: 0.005 },
      { name: "p99_latency_ms", service, value: p99, unit: "ms", baseline: 200 },
      { name: "cpu_saturation", service, value: alert.saturation ?? 0.6, unit: "ratio", baseline: 0.4 },
    ],
    deploys: [],
    topology: [{ service, tier: "tier-1", dependsOn: [], replicas: 4, maxReplicas: 8 }],
    health: [
      {
        service,
        errorRate,
        p99LatencyMs: p99,
        saturation: alert.saturation ?? 0.6,
        healthy: errorRate < 0.02 && p99 < 400,
      },
    ],
    flags: { circuitBreakers: {}, throttledClients: [], cacheFlushed: false, rolledBack: {} },
  };
}
