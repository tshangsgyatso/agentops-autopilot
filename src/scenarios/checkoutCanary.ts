import type { ProductionTwin } from "@/lib/types";
import type { ScenarioDefinition } from "@/scenarios/types";

const CLOCK = "2026-12-27T22:14:00.000Z";

export function buildCheckoutTwin(): ProductionTwin {
  return {
    scenarioId: "checkout-canary-5xx",
    clockIso: CLOCK,
    alert: {
      title: "Checkout 5xx spike after canary deploy",
      service: "checkout-api",
      summary:
        "checkout-api error rate jumped from 0.4% to 18.7% two minutes after canary v2.18.0 reached 25% of traffic. Card authorizations failing.",
      errorRate: 0.187,
      p99LatencyMs: 1840,
      saturation: 0.71,
      startedAt: "2026-12-27T22:12:08.000Z",
      labels: { env: "prod", region: "us-east-1", pager: "checkout-oncall" },
    },
    logs: [
      {
        id: "log_chk_1",
        ts: "2026-12-27T22:12:11.000Z",
        service: "checkout-api",
        level: "error",
        message: "TypeError: Cannot read properties of undefined (reading 'captureId') at PaymentCapture.finalize",
        signature: "checkout.capture.undefined_captureId",
      },
      {
        id: "log_chk_2",
        ts: "2026-12-27T22:12:14.000Z",
        service: "checkout-api",
        level: "error",
        message: "POST /v1/checkout/confirm 500 version=2.18.0 canary=true",
        signature: "checkout.http.500",
      },
      {
        id: "log_chk_3",
        ts: "2026-12-27T22:12:19.000Z",
        service: "payments-gateway",
        level: "warn",
        message: "upstream checkout-api returned 500 for capture request order=ord_91822",
        signature: "payments.upstream.500",
      },
      {
        id: "log_chk_4",
        ts: "2026-12-27T22:11:02.000Z",
        service: "checkout-api",
        level: "info",
        message: "deploy v2.18.0 canary started percent=25",
        signature: "checkout.deploy.canary",
      },
      {
        id: "log_chk_5",
        ts: "2026-12-27T22:10:40.000Z",
        service: "checkout-api",
        level: "info",
        message: "POST /v1/checkout/confirm 200 version=2.17.4",
        signature: "checkout.http.200",
      },
    ],
    metrics: [
      { name: "http_error_rate", service: "checkout-api", value: 0.187, unit: "ratio", baseline: 0.004 },
      { name: "p99_latency_ms", service: "checkout-api", value: 1840, unit: "ms", baseline: 240 },
      { name: "canary_error_rate", service: "checkout-api", value: 0.62, unit: "ratio", baseline: 0.004 },
      { name: "stable_error_rate", service: "checkout-api", value: 0.006, unit: "ratio", baseline: 0.004 },
      { name: "http_error_rate", service: "payments-gateway", value: 0.041, unit: "ratio", baseline: 0.003 },
      { name: "cpu_saturation", service: "checkout-api", value: 0.71, unit: "ratio", baseline: 0.42 },
    ],
    deploys: [
      {
        id: "dep_chk_2180",
        service: "checkout-api",
        version: "2.18.0",
        previousVersion: "2.17.4",
        deployedAt: "2026-12-27T22:11:00.000Z",
        author: "release-bot",
        change: "Rewrite payment capture finalizer; canary 25%",
        canaryPercent: 25,
      },
      {
        id: "dep_chk_2174",
        service: "checkout-api",
        version: "2.17.4",
        previousVersion: "2.17.3",
        deployedAt: "2026-12-26T16:02:00.000Z",
        author: "maya.chen",
        change: "Retry budget tweak for tax service",
      },
    ],
    topology: [
      { service: "checkout-api", tier: "tier-0", dependsOn: ["payments-gateway", "cart-service", "inventory-api"], replicas: 12, maxReplicas: 24 },
      { service: "payments-gateway", tier: "tier-0", dependsOn: ["card-processor"], replicas: 8, maxReplicas: 16 },
      { service: "cart-service", tier: "tier-1", dependsOn: ["redis-cart"], replicas: 6, maxReplicas: 12 },
      { service: "inventory-api", tier: "tier-1", dependsOn: ["postgres-inventory"], replicas: 6, maxReplicas: 12 },
      { service: "card-processor", tier: "tier-0", dependsOn: [], replicas: 4, maxReplicas: 8 },
      { service: "redis-cart", tier: "tier-1", dependsOn: [], replicas: 3, maxReplicas: 3 },
      { service: "postgres-inventory", tier: "tier-1", dependsOn: [], replicas: 2, maxReplicas: 2 },
    ],
    health: [
      { service: "checkout-api", errorRate: 0.187, p99LatencyMs: 1840, saturation: 0.71, healthy: false },
      { service: "payments-gateway", errorRate: 0.041, p99LatencyMs: 620, saturation: 0.55, healthy: false },
      { service: "cart-service", errorRate: 0.004, p99LatencyMs: 90, saturation: 0.33, healthy: true },
      { service: "inventory-api", errorRate: 0.003, p99LatencyMs: 110, saturation: 0.29, healthy: true },
    ],
    flags: { circuitBreakers: {}, throttledClients: [], cacheFlushed: false, rolledBack: {} },
  };
}

export const checkoutCanaryScenario: ScenarioDefinition = {
  id: "checkout-canary-5xx",
  title: "Checkout 5xx Spike after Canary Deploy",
  service: "checkout-api",
  severityHint: "SEV-1",
  blurb: "A 25% canary of checkout-api v2.18.0 starts throwing capture finalizer errors. Stable pods stay healthy.",
  expectedRootCauseId: "bad_canary_deploy",
  expectedPrimaryAction: "rollback_deploy",
  highRiskExpected: true,
  alert: buildCheckoutTwin().alert,
  buildTwin: buildCheckoutTwin,
};
