import type { ProductionTwin } from "@/lib/types";
import type { ScenarioDefinition } from "@/scenarios/types";

const CLOCK = "2026-12-27T15:06:00.000Z";

export function buildPaymentTwin(): ProductionTwin {
  return {
    scenarioId: "payment-429-cascade",
    clockIso: CLOCK,
    alert: {
      title: "Payment authorization 429 cascade",
      service: "payments-gateway",
      summary:
        "Third-party card processor began returning HTTP 429. payments-gateway retries amplified traffic and checkout confirmations are timing out.",
      errorRate: 0.143,
      p99LatencyMs: 3120,
      saturation: 0.88,
      startedAt: "2026-12-27T15:03:40.000Z",
      labels: { env: "prod", region: "us-west-2", pager: "payments-oncall" },
    },
    logs: [
      {
        id: "log_pay_1",
        ts: "2026-12-27T15:03:42.000Z",
        service: "card-processor",
        level: "warn",
        message: "HTTP 429 Too Many Requests from processor=northline retry-after=2",
        signature: "processor.http.429",
      },
      {
        id: "log_pay_2",
        ts: "2026-12-27T15:03:45.000Z",
        service: "payments-gateway",
        level: "error",
        message: "retry storm attempt=4 processor 429; client budget exhausted",
        signature: "payments.retry_storm",
      },
      {
        id: "log_pay_3",
        ts: "2026-12-27T15:03:51.000Z",
        service: "checkout-api",
        level: "error",
        message: "confirm timeout waiting on payments-gateway order=ord_22019",
        signature: "checkout.payment_timeout",
      },
      {
        id: "log_pay_4",
        ts: "2026-12-27T15:02:10.000Z",
        service: "payments-gateway",
        level: "info",
        message: "no deploy in window; processor status page reports elevated 429s",
        signature: "payments.vendor_notice",
      },
    ],
    metrics: [
      { name: "upstream_429_rate", service: "card-processor", value: 0.37, unit: "ratio", baseline: 0.002 },
      { name: "retry_amplification", service: "payments-gateway", value: 3.8, unit: "x", baseline: 1.1 },
      { name: "http_error_rate", service: "payments-gateway", value: 0.143, unit: "ratio", baseline: 0.004 },
      { name: "p99_latency_ms", service: "payments-gateway", value: 3120, unit: "ms", baseline: 280 },
      { name: "http_error_rate", service: "checkout-api", value: 0.071, unit: "ratio", baseline: 0.004 },
      { name: "cpu_saturation", service: "payments-gateway", value: 0.88, unit: "ratio", baseline: 0.4 },
    ],
    deploys: [
      {
        id: "dep_pay_551",
        service: "payments-gateway",
        version: "5.5.1",
        previousVersion: "5.5.0",
        deployedAt: "2026-12-25T11:00:00.000Z",
        author: "ops-bot",
        change: "Certificate rotation",
      },
    ],
    topology: [
      { service: "payments-gateway", tier: "tier-0", dependsOn: ["card-processor"], replicas: 8, maxReplicas: 16 },
      { service: "card-processor", tier: "tier-0", dependsOn: [], replicas: 4, maxReplicas: 8 },
      { service: "checkout-api", tier: "tier-0", dependsOn: ["payments-gateway"], replicas: 12, maxReplicas: 24 },
      { service: "ledger-api", tier: "tier-1", dependsOn: ["payments-gateway"], replicas: 4, maxReplicas: 8 },
    ],
    health: [
      { service: "payments-gateway", errorRate: 0.143, p99LatencyMs: 3120, saturation: 0.88, healthy: false },
      { service: "card-processor", errorRate: 0.37, p99LatencyMs: 900, saturation: 0.7, healthy: false },
      { service: "checkout-api", errorRate: 0.071, p99LatencyMs: 2400, saturation: 0.64, healthy: false },
      { service: "ledger-api", errorRate: 0.02, p99LatencyMs: 410, saturation: 0.4, healthy: true },
    ],
    flags: { circuitBreakers: {}, throttledClients: [], cacheFlushed: false, rolledBack: {} },
  };
}

export const payment429Scenario: ScenarioDefinition = {
  id: "payment-429-cascade",
  title: "Third-Party Payment API 429 Cascade",
  service: "payments-gateway",
  severityHint: "SEV-1",
  blurb: "The card processor rate-limits the gateway. Blind retries amplify load and checkout starts timing out.",
  expectedRootCauseId: "dependency_rate_limit",
  expectedPrimaryAction: "enable_circuit_breaker",
  highRiskExpected: false,
  alert: buildPaymentTwin().alert,
  buildTwin: buildPaymentTwin,
};
