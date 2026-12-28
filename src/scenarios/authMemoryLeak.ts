import type { ProductionTwin } from "@/lib/types";
import type { ScenarioDefinition } from "@/scenarios/types";

const CLOCK = "2026-12-27T11:22:00.000Z";

export function buildAuthTwin(): ProductionTwin {
  return {
    scenarioId: "auth-memory-leak",
    clockIso: CLOCK,
    alert: {
      title: "Auth service OOM restarts under steady traffic",
      service: "auth-service",
      summary:
        "auth-service heap climbs linearly after v4.9.0. Pods OOMKill every ~18 minutes; login success rate falling.",
      errorRate: 0.094,
      p99LatencyMs: 1560,
      saturation: 0.91,
      startedAt: "2026-12-27T10:48:00.000Z",
      labels: { env: "prod", region: "us-east-1", pager: "identity-oncall" },
    },
    logs: [
      {
        id: "log_auth_1",
        ts: "2026-12-27T11:18:04.000Z",
        service: "auth-service",
        level: "error",
        message: "OOMKilled container auth-service heap=1.9Gi version=4.9.0",
        signature: "auth.oomkill",
      },
      {
        id: "log_auth_2",
        ts: "2026-12-27T11:12:40.000Z",
        service: "auth-service",
        level: "warn",
        message: "session cache entries=184220 unbounded growth suspected listener leak",
        signature: "auth.session_cache_growth",
      },
      {
        id: "log_auth_3",
        ts: "2026-12-27T11:05:11.000Z",
        service: "auth-service",
        level: "warn",
        message: "GC pause 840ms heap_after=1.6Gi version=4.9.0",
        signature: "auth.gc_pressure",
      },
      {
        id: "log_auth_4",
        ts: "2026-12-27T09:02:00.000Z",
        service: "auth-service",
        level: "info",
        message: "deploy v4.9.0 completed rolling restart",
        signature: "auth.deploy",
      },
      {
        id: "log_auth_5",
        ts: "2026-12-27T08:50:00.000Z",
        service: "auth-service",
        level: "info",
        message: "heap stable at 620Mi version=4.8.6",
        signature: "auth.heap_ok",
      },
    ],
    metrics: [
      { name: "heap_used_mb", service: "auth-service", value: 1860, unit: "MiB", baseline: 640 },
      { name: "restart_count_1h", service: "auth-service", value: 3, unit: "count", baseline: 0 },
      { name: "http_error_rate", service: "auth-service", value: 0.094, unit: "ratio", baseline: 0.002 },
      { name: "p99_latency_ms", service: "auth-service", value: 1560, unit: "ms", baseline: 120 },
      { name: "login_success_rate", service: "auth-service", value: 0.91, unit: "ratio", baseline: 0.997 },
      { name: "cpu_saturation", service: "auth-service", value: 0.91, unit: "ratio", baseline: 0.35 },
    ],
    deploys: [
      {
        id: "dep_auth_490",
        service: "auth-service",
        version: "4.9.0",
        previousVersion: "4.8.6",
        deployedAt: "2026-12-27T09:00:00.000Z",
        author: "sam.okonkwo",
        change: "Add device fingerprint session listener",
      },
    ],
    topology: [
      { service: "auth-service", tier: "tier-0", dependsOn: ["redis-sessions", "postgres-identity"], replicas: 8, maxReplicas: 16 },
      { service: "redis-sessions", tier: "tier-0", dependsOn: [], replicas: 3, maxReplicas: 3 },
      { service: "postgres-identity", tier: "tier-0", dependsOn: [], replicas: 2, maxReplicas: 2 },
      { service: "api-gateway", tier: "tier-0", dependsOn: ["auth-service"], replicas: 10, maxReplicas: 20 },
    ],
    health: [
      { service: "auth-service", errorRate: 0.094, p99LatencyMs: 1560, saturation: 0.91, healthy: false },
      { service: "api-gateway", errorRate: 0.033, p99LatencyMs: 480, saturation: 0.5, healthy: false },
      { service: "redis-sessions", errorRate: 0.0, p99LatencyMs: 8, saturation: 0.4, healthy: true },
      { service: "postgres-identity", errorRate: 0.001, p99LatencyMs: 20, saturation: 0.36, healthy: true },
    ],
    flags: { circuitBreakers: {}, throttledClients: [], cacheFlushed: false, rolledBack: {} },
  };
}

export const authMemoryLeakScenario: ScenarioDefinition = {
  id: "auth-memory-leak",
  title: "Auth Service Memory Leak",
  service: "auth-service",
  severityHint: "SEV-1",
  blurb: "auth-service v4.9.0 leaks session listeners. Heap climbs until OOMKill; logins fail during restarts.",
  expectedRootCauseId: "memory_leak_deploy",
  expectedPrimaryAction: "rollback_deploy",
  highRiskExpected: true,
  alert: buildAuthTwin().alert,
  buildTwin: buildAuthTwin,
};
