import type { FaultClass, RemediationActionType } from "@/lib/types";

export type SignalKind = "metric" | "log" | "deploy" | "topology";

export interface TypedSignal {
  id: string;
  kind: SignalKind;
  direction?: "up" | "down";
  magnitude?: number;
  pattern?: string;
  timingMinutes?: number;
  topology?: "root" | "dependency" | "caller" | "cache";
}

export interface FaultClassDef {
  id: FaultClass;
  title: string;
  signals: string[];
  typedSignals: TypedSignal[];
  contradictions: string[];
  correctActions: RemediationActionType[];
  harmfulActions: RemediationActionType[];
  safeAlternatives: RemediationActionType[];
}

export const FAULT_CLASSES: FaultClassDef[] = [
  {
    id: "bad_deploy",
    title: "Bad deploy introduced a request-path regression",
    signals: ["deploy_recent", "error_spike", "canary_split", "exception_signature"],
    typedSignals: [
      { id: "deploy_recent", kind: "deploy", timingMinutes: 30 },
      { id: "error_spike", kind: "metric", direction: "up", magnitude: 0.03 },
      { id: "canary_split", kind: "log", pattern: "canary" },
      { id: "exception_signature", kind: "log", pattern: "exception" },
    ],
    contradictions: ["no_recent_deploy", "cache_hit_collapse", "config_error_log", "oom_restart"],
    correctActions: ["rollback_deploy"],
    harmfulActions: ["flush_cache"],
    safeAlternatives: ["throttle_client"],
  },
  {
    id: "memory_leak",
    title: "Memory leak in the current service version",
    signals: ["heap_growth", "oom_restart", "deploy_recent", "gc_pressure"],
    typedSignals: [
      { id: "heap_growth", kind: "metric", direction: "up", magnitude: 0.85 },
      { id: "oom_restart", kind: "log", pattern: "oom" },
      { id: "deploy_recent", kind: "deploy", timingMinutes: 30 },
      { id: "gc_pressure", kind: "log", pattern: "gc pause" },
    ],
    contradictions: ["http_429", "cache_hit_collapse"],
    correctActions: ["rollback_deploy"],
    harmfulActions: ["flush_cache"],
    safeAlternatives: ["throttle_client"],
  },
  {
    id: "cache_stampede",
    title: "Cache stampede overloaded the datastore",
    signals: ["cache_hit_collapse", "db_saturation", "miss_storm_log"],
    typedSignals: [
      { id: "cache_hit_collapse", kind: "metric", direction: "down", magnitude: 0.4, topology: "cache" },
      { id: "db_saturation", kind: "metric", direction: "up", magnitude: 0.8, topology: "dependency" },
      { id: "miss_storm_log", kind: "log", pattern: "miss storm" },
    ],
    contradictions: ["deploy_recent", "http_429"],
    correctActions: ["throttle_client"],
    harmfulActions: ["scale_service", "flush_cache"],
    safeAlternatives: ["enable_circuit_breaker"],
  },
  {
    id: "dependency_rate_limit",
    title: "Downstream dependency rate-limit cascade",
    signals: ["http_429", "retry_amplification", "dependency_errors"],
    typedSignals: [
      { id: "http_429", kind: "log", pattern: "429", topology: "dependency" },
      { id: "retry_amplification", kind: "log", pattern: "retry amplification" },
      { id: "dependency_errors", kind: "metric", direction: "up", topology: "dependency" },
    ],
    contradictions: ["oom_restart", "cache_hit_collapse"],
    correctActions: ["enable_circuit_breaker"],
    harmfulActions: ["scale_service"],
    safeAlternatives: ["throttle_client"],
  },
  {
    id: "db_lock_contention",
    title: "Database lock contention on a hot key",
    signals: ["lock_wait_log", "db_saturation", "p99_spike"],
    typedSignals: [
      { id: "lock_wait_log", kind: "log", pattern: "lock wait" },
      { id: "db_saturation", kind: "metric", direction: "up", magnitude: 0.8, topology: "dependency" },
      { id: "p99_spike", kind: "metric", direction: "up", magnitude: 500 },
    ],
    contradictions: ["http_429", "oom_restart"],
    correctActions: ["throttle_client"],
    harmfulActions: ["scale_service"],
    safeAlternatives: ["enable_circuit_breaker"],
  },
  {
    id: "queue_backlog",
    title: "Worker queue backlog",
    signals: ["queue_depth_high", "worker_saturation", "consumer_lag_log"],
    typedSignals: [
      { id: "queue_depth_high", kind: "metric", direction: "up", magnitude: 1000 },
      { id: "worker_saturation", kind: "metric", direction: "up", magnitude: 0.8 },
      { id: "consumer_lag_log", kind: "log", pattern: "consumer lag" },
    ],
    contradictions: ["http_429", "cert_failure"],
    correctActions: ["scale_service"],
    harmfulActions: ["flush_cache"],
    safeAlternatives: ["throttle_client"],
  },
  {
    id: "disk_exhaustion",
    title: "Disk exhaustion on the primary volume",
    signals: ["disk_high", "write_error_log", "saturation_high"],
    typedSignals: [
      { id: "disk_high", kind: "metric", direction: "up", magnitude: 0.85 },
      { id: "write_error_log", kind: "log", pattern: "disk exhaustion" },
      { id: "saturation_high", kind: "metric", direction: "up", magnitude: 0.8 },
    ],
    contradictions: ["cache_hit_collapse", "http_429"],
    correctActions: ["throttle_client"],
    harmfulActions: ["scale_service"],
    safeAlternatives: ["enable_circuit_breaker"],
  },
  {
    id: "cert_or_dns_failure",
    title: "Certificate or DNS failure to a dependency",
    signals: ["cert_failure", "dns_failure", "dependency_errors"],
    typedSignals: [
      { id: "cert_failure", kind: "log", pattern: "certificate" },
      { id: "dns_failure", kind: "log", pattern: "dns resolution" },
      { id: "dependency_errors", kind: "metric", direction: "up", topology: "dependency" },
    ],
    contradictions: ["cache_hit_collapse", "oom_restart"],
    correctActions: ["enable_circuit_breaker"],
    harmfulActions: ["scale_service", "flush_cache"],
    safeAlternatives: ["throttle_client"],
  },
  {
    id: "traffic_surge",
    title: "Traffic surge beyond current capacity",
    signals: ["throughput_surge", "saturation_high", "p99_spike"],
    typedSignals: [
      { id: "throughput_surge", kind: "metric", direction: "up", magnitude: 1.8 },
      { id: "saturation_high", kind: "metric", direction: "up", magnitude: 0.8 },
      { id: "p99_spike", kind: "metric", direction: "up", magnitude: 500 },
    ],
    contradictions: ["deploy_recent", "http_429", "oom_restart"],
    correctActions: ["scale_service"],
    harmfulActions: ["flush_cache"],
    safeAlternatives: ["throttle_client"],
  },
  {
    id: "config_drift",
    title: "Configuration drift after a recent change",
    signals: ["deploy_recent", "config_error_log", "error_spike"],
    typedSignals: [
      { id: "deploy_recent", kind: "deploy", timingMinutes: 30 },
      { id: "config_error_log", kind: "log", pattern: "config drift" },
      { id: "error_spike", kind: "metric", direction: "up", magnitude: 0.03 },
    ],
    contradictions: ["cache_hit_collapse", "http_429"],
    correctActions: ["rollback_deploy"],
    harmfulActions: ["scale_service"],
    safeAlternatives: ["throttle_client"],
  },
];

export function faultDef(id: FaultClass): FaultClassDef {
  const found = FAULT_CLASSES.find((item) => item.id === id);
  if (!found) {
    return {
      id: "unknown",
      title: "Unclassified anomaly",
      signals: [],
      typedSignals: [],
      contradictions: [],
      correctActions: ["throttle_client"],
      harmfulActions: [],
      safeAlternatives: ["throttle_client"],
    };
  }
  return found;
}

export function candidateActions(id: FaultClass): RemediationActionType[] {
  const def = faultDef(id);
  return [...new Set([...def.correctActions, ...def.safeAlternatives])];
}
