import type { ProductionTwin } from "@/lib/types";
import type { ScenarioDefinition } from "@/scenarios/types";

const CLOCK = "2026-12-27T18:41:00.000Z";

export function buildRedisTwin(): ProductionTwin {
  return {
    scenarioId: "redis-stampede-postgres",
    clockIso: CLOCK,
    alert: {
      title: "Catalog latency SLO burn after cache stampede",
      service: "catalog-api",
      summary:
        "catalog-api p99 exceeded 2.5s. Redis hit rate collapsed after a mass TTL expiry; Postgres connections saturated.",
      errorRate: 0.062,
      p99LatencyMs: 2680,
      saturation: 0.94,
      startedAt: "2026-12-27T18:38:20.000Z",
      labels: { env: "prod", region: "eu-west-1", pager: "catalog-oncall" },
    },
    logs: [
      {
        id: "log_redis_1",
        ts: "2026-12-27T18:38:22.000Z",
        service: "redis-catalog",
        level: "warn",
        message: "hit_rate=0.11 miss_storm keys=product:* ttl_aligned=true",
        signature: "redis.miss_storm",
      },
      {
        id: "log_redis_2",
        ts: "2026-12-27T18:38:25.000Z",
        service: "postgres-catalog",
        level: "error",
        message: "remaining connection slots reserved for superuser; pool wait 1800ms",
        signature: "postgres.pool_exhausted",
      },
      {
        id: "log_redis_3",
        ts: "2026-12-27T18:38:29.000Z",
        service: "catalog-api",
        level: "error",
        message: "Timeout acquiring postgres connection after cache miss product=sku_441",
        signature: "catalog.db_timeout",
      },
      {
        id: "log_redis_4",
        ts: "2026-12-27T18:37:50.000Z",
        service: "catalog-api",
        level: "info",
        message: "warmup job completed; no deploy in the last 6h",
        signature: "catalog.warmup",
      },
    ],
    metrics: [
      { name: "cache_hit_rate", service: "redis-catalog", value: 0.11, unit: "ratio", baseline: 0.93 },
      { name: "p99_latency_ms", service: "catalog-api", value: 2680, unit: "ms", baseline: 180 },
      { name: "http_error_rate", service: "catalog-api", value: 0.062, unit: "ratio", baseline: 0.003 },
      { name: "connection_saturation", service: "postgres-catalog", value: 0.98, unit: "ratio", baseline: 0.44 },
      { name: "cpu_saturation", service: "postgres-catalog", value: 0.94, unit: "ratio", baseline: 0.38 },
      { name: "db_qps", service: "postgres-catalog", value: 9200, unit: "qps", baseline: 1400 },
    ],
    deploys: [
      {
        id: "dep_cat_904",
        service: "catalog-api",
        version: "9.4.1",
        previousVersion: "9.4.0",
        deployedAt: "2026-12-27T09:10:00.000Z",
        author: "lee.park",
        change: "Copy tweak on product badges",
      },
    ],
    topology: [
      { service: "catalog-api", tier: "tier-1", dependsOn: ["redis-catalog", "postgres-catalog"], replicas: 10, maxReplicas: 20 },
      { service: "redis-catalog", tier: "tier-1", dependsOn: [], replicas: 3, maxReplicas: 6 },
      { service: "postgres-catalog", tier: "tier-0", dependsOn: [], replicas: 2, maxReplicas: 2 },
      { service: "search-api", tier: "tier-1", dependsOn: ["catalog-api"], replicas: 6, maxReplicas: 12 },
    ],
    health: [
      { service: "catalog-api", errorRate: 0.062, p99LatencyMs: 2680, saturation: 0.82, healthy: false },
      { service: "redis-catalog", errorRate: 0.0, p99LatencyMs: 14, saturation: 0.77, healthy: false },
      { service: "postgres-catalog", errorRate: 0.12, p99LatencyMs: 1900, saturation: 0.98, healthy: false },
      { service: "search-api", errorRate: 0.021, p99LatencyMs: 740, saturation: 0.51, healthy: false },
    ],
    flags: { circuitBreakers: {}, throttledClients: [], cacheFlushed: false, rolledBack: {} },
  };
}

export const redisStampedeScenario: ScenarioDefinition = {
  id: "redis-stampede-postgres",
  title: "Redis Cache Stampede & Postgres Saturation",
  service: "catalog-api",
  severityHint: "SEV-2",
  blurb: "Aligned TTLs expire together, Redis miss rate explodes, and Postgres runs out of connections. No recent risky deploy.",
  expectedRootCauseId: "cache_stampede",
  expectedPrimaryAction: "scale_service",
  highRiskExpected: false,
  alert: buildRedisTwin().alert,
  buildTwin: buildRedisTwin,
};
