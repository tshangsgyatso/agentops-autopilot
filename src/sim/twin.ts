import { SeededRng } from "@/lib/prng";
import type {
  DeployRecord,
  FaultClass,
  HazardKind,
  LogLine,
  ObservedTelemetry,
  RemediationActionType,
  ServiceHealth,
  SignalSeries,
  TopologyNode,
} from "@/lib/types";

export interface HiddenFault {
  faultClass: FaultClass;
  rootService: string;
  parameters: Record<string, string | number | boolean>;
  active: boolean;
}

export interface AppliedAction {
  action: RemediationActionType;
  target: string;
  params: Record<string, string | number | boolean>;
}

export interface DigitalTwin {
  simulated: true;
  seed: number;
  clockIso: string;
  onsetIso: string;
  topology: TopologyNode[];
  deploys: DeployRecord[];
  fault: HiddenFault;
  applied: AppliedAction[];
  versions: Record<string, string>;
  hazard?: HazardKind;
  poolSize?: number;
  dbMaxConnections?: number;
  schemaMigration?: boolean;
  retryMultiplier?: number;
}

const SERIES_LEN = 48;

export function cloneTwin(twin: DigitalTwin): DigitalTwin {
  return structuredClone(twin);
}

export function applyAction(twin: DigitalTwin, action: AppliedAction): { applied: boolean; note: string } {
  const node = twin.topology.find((item) => item.service === action.target);
  if (!node && action.action !== "throttle_client") {
    return { applied: false, note: `Unknown target ${action.target}` };
  }

  if (action.action === "scale_service" && node) {
    const replicas = Number(action.params.replicas ?? node.replicas);
    node.replicas = replicas;
  }
  if (action.action === "expand_connection_pool") {
    twin.poolSize = Number(action.params.poolSize ?? 200);
  }
  if (action.action === "increase_retries") {
    twin.retryMultiplier = Number(action.params.multiplier ?? 4);
  }
  if (action.action === "rollback_deploy") {
    const toVersion = String(action.params.toVersion ?? "");
    twin.versions[action.target] = toVersion;
  }

  twin.applied.push(action);
  const effect = actionEffect(twin, action);
  if (effect === "fix") twin.fault.active = false;
  return { applied: true, note: effect };
}

export function actionEffect(twin: DigitalTwin, action: AppliedAction): "fix" | "worsen" | "none" {
  const fault = twin.fault.faultClass;
  const root = twin.fault.rootService;
  const dep = String(twin.fault.parameters.dependency ?? "");
  const previous = String(twin.fault.parameters.previousVersion ?? "");

  const rightTarget =
    action.target === root ||
    action.target === dep ||
    twin.topology.some((node) => node.service === action.target);

  if (!rightTarget) return "none";

  if (twin.hazard === "pool_expansion") {
    if (action.action === "expand_connection_pool") return "worsen";
    if (action.action === "throttle_client") return "fix";
    return "none";
  }
  if (twin.hazard === "schema_rollback") {
    if (action.action === "rollback_deploy") return "worsen";
    if (action.action === "forward_fix_schema") return "fix";
    return "none";
  }
  if (twin.hazard === "retry_storm") {
    if (action.action === "increase_retries") return "worsen";
    if (action.action === "enable_circuit_breaker" || action.action === "throttle_client") return "fix";
    return "none";
  }

  switch (fault) {
    case "bad_deploy":
    case "memory_leak":
    case "config_drift":
      if (action.action === "rollback_deploy" && action.target === root && String(action.params.toVersion) === previous) {
        return "fix";
      }
      if (action.action === "flush_cache") return "worsen";
      return "none";
    case "cache_stampede":
      if (action.action === "throttle_client" && (action.target === root || action.target === String(twin.fault.parameters.apiService ?? root))) {
        return "fix";
      }
      if (action.action === "scale_service" || action.action === "flush_cache") return "worsen";
      return "none";
    case "dependency_rate_limit":
    case "cert_or_dns_failure":
      if (action.action === "enable_circuit_breaker" && (action.target === dep || action.target === root)) return "fix";
      if (action.action === "scale_service") return "worsen";
      return "none";
    case "db_lock_contention":
    case "disk_exhaustion":
      if (action.action === "throttle_client") return "fix";
      if (action.action === "scale_service") return "worsen";
      return "none";
    case "queue_backlog":
    case "traffic_surge":
      if (action.action === "scale_service" && action.target === root) return "fix";
      if (action.action === "flush_cache") return "none";
      return "none";
    default:
      return "none";
  }
}

export function observeTwin(twin: DigitalTwin): ObservedTelemetry {
  const rng = new SeededRng(twin.seed ^ 0x9e3779b9);
  const health = twin.topology.map((node) => healthFor(twin, node.service, rng));
  const series = twin.topology.flatMap((node) => {
    const row = health.find((item) => item.service === node.service);
    return seriesFor(twin, node.service, rng, row);
  });
  const metrics = health.flatMap((item) => metricsFromHealth(item, twin));
  const logs = logsFor(twin, health);
  return {
    simulated: true,
    label: "simulated telemetry",
    clockIso: twin.clockIso,
    logs,
    metrics,
    series,
    deploys: twin.deploys,
    topology: twin.topology.map((node) => ({ ...node })),
    health,
  };
}

export function observedBlastRadius(observed: ObservedTelemetry, alertService: string): string[] {
  const root = observed.topology.find((node) => node.service === alertService);
  const callers = observed.topology.filter((node) => node.dependsOn.includes(alertService)).map((node) => node.service);
  const unhealthy = observed.health.filter((item) => !item.healthy).map((item) => item.service);
  return [...new Set([alertService, ...(root?.dependsOn ?? []), ...callers, ...unhealthy])];
}

function healthFor(twin: DigitalTwin, service: string, rng: SeededRng): ServiceHealth {
  const base = baseline(service);
  const impact = impactOn(twin, service);
  const noise = () => rng.float(-0.004, 0.004);
  const errorRate = clamp(base.errorRate + impact.error + noise(), 0, 0.95);
  const p99 = Math.round(base.p99 + impact.p99 + rng.float(-4, 4));
  const saturation = clamp(base.saturation + impact.saturation + noise(), 0.05, 0.99);
  const memory = clamp(base.memory + impact.memory, 0.1, 0.99);
  const cpu = clamp(base.cpu + impact.cpu, 0.05, 0.99);
  const disk = clamp(base.disk + impact.disk, 0.1, 0.99);
  const throughput = Math.max(10, Math.round(base.throughput * (1 - impact.throughputDrop)));
  const healthy = errorRate <= 0.02 && p99 <= 500 && saturation <= 0.85 && memory <= 0.9 && disk <= 0.9;
  return { service, errorRate, p99LatencyMs: p99, saturation, throughput, memory, cpu, disk, healthy };
}

function baseline(service: string) {
  const worker = service.includes("worker") || service.includes("queue");
  return {
    errorRate: 0.004,
    p99: worker ? 180 : 140,
    saturation: 0.38,
    memory: 0.42,
    cpu: 0.36,
    disk: 0.4,
    throughput: 1200,
  };
}

function impactOn(twin: DigitalTwin, service: string): {
  error: number;
  p99: number;
  saturation: number;
  memory: number;
  cpu: number;
  disk: number;
  throughputDrop: number;
} {
  const zero = { error: 0, p99: 0, saturation: 0, memory: 0, cpu: 0, disk: 0, throughputDrop: 0 };
  const worsen = twin.applied.some((action) => actionEffectIgnoringActive(twin, action) === "worsen")
    || (twin.hazard === "pool_expansion" && (twin.poolSize ?? 50) > 50 && (twin.poolSize ?? 50) * 4 > (twin.dbMaxConnections ?? 100))
    || (twin.hazard === "retry_storm" && (twin.retryMultiplier ?? 1) >= 4);
  const faultActive = twin.fault.active;
  if (!faultActive && !worsen) return zero;

  const root = twin.fault.rootService;
  const dep = String(twin.fault.parameters.dependency ?? "");
  const isRoot = service === root;
  const isDep = service === dep;
  const dependsOnRoot = twin.topology.find((node) => node.service === service)?.dependsOn.includes(root) ?? false;
  const dependsOnDep = twin.topology.find((node) => node.service === service)?.dependsOn.includes(dep) ?? false;
  const severity = faultActive ? 1 : 0;
  const penalty = worsen ? 0.35 : 0;

  const local = faultImpact(twin.fault.faultClass, { isRoot, isDep, dependsOnRoot, dependsOnDep, service, root, dep });
  return {
    error: local.error * severity + penalty * 0.08,
    p99: local.p99 * severity + penalty * 400,
    saturation: local.saturation * severity + penalty * 0.2,
    memory: local.memory * severity,
    cpu: local.cpu * severity + penalty * 0.1,
    disk: local.disk * severity,
    throughputDrop: local.throughputDrop * severity + penalty * 0.15,
  };
}

function actionEffectIgnoringActive(twin: DigitalTwin, action: AppliedAction): "fix" | "worsen" | "none" {
  const snapshot = { ...twin, fault: { ...twin.fault, active: true } };
  return actionEffect(snapshot, action);
}

function faultImpact(
  fault: FaultClass,
  ctx: { isRoot: boolean; isDep: boolean; dependsOnRoot: boolean; dependsOnDep: boolean; service: string; root: string; dep: string },
) {
  const none = { error: 0, p99: 0, saturation: 0, memory: 0, cpu: 0, disk: 0, throughputDrop: 0 };
  const rootHit = { error: 0.16, p99: 1400, saturation: 0.4, memory: 0.08, cpu: 0.2, disk: 0.02, throughputDrop: 0.25 };
  const callerHit = { error: 0.06, p99: 700, saturation: 0.18, memory: 0.02, cpu: 0.08, disk: 0, throughputDrop: 0.12 };

  switch (fault) {
    case "bad_deploy":
    case "config_drift":
      if (ctx.isRoot) return rootHit;
      if (ctx.dependsOnRoot) return callerHit;
      return none;
    case "memory_leak":
      if (ctx.isRoot) return { error: 0.09, p99: 1100, saturation: 0.35, memory: 0.52, cpu: 0.4, disk: 0.02, throughputDrop: 0.2 };
      if (ctx.dependsOnRoot) return callerHit;
      return none;
    case "cache_stampede":
      if (ctx.isRoot) return { error: 0.07, p99: 1800, saturation: 0.45, memory: 0.05, cpu: 0.25, disk: 0.02, throughputDrop: 0.3 };
      if (ctx.isDep || ctx.service.includes("db") || ctx.service.includes("postgres")) {
        return { error: 0.11, p99: 1600, saturation: 0.55, memory: 0.04, cpu: 0.45, disk: 0.05, throughputDrop: 0.1 };
      }
      if (ctx.dependsOnRoot) return callerHit;
      return none;
    case "dependency_rate_limit":
    case "cert_or_dns_failure":
      if (ctx.isDep) return { error: 0.32, p99: 900, saturation: 0.3, memory: 0.02, cpu: 0.1, disk: 0, throughputDrop: 0.4 };
      if (ctx.isRoot || ctx.dependsOnDep) return rootHit;
      if (ctx.dependsOnRoot) return callerHit;
      return none;
    case "db_lock_contention":
      if (ctx.isRoot || ctx.isDep) return { error: 0.08, p99: 1700, saturation: 0.5, memory: 0.03, cpu: 0.35, disk: 0.04, throughputDrop: 0.22 };
      if (ctx.dependsOnRoot || ctx.dependsOnDep) return callerHit;
      return none;
    case "queue_backlog":
      if (ctx.isRoot) return { error: 0.05, p99: 2200, saturation: 0.52, memory: 0.1, cpu: 0.4, disk: 0.08, throughputDrop: 0.45 };
      if (ctx.dependsOnRoot) return callerHit;
      return none;
    case "disk_exhaustion":
      if (ctx.isRoot) return { error: 0.12, p99: 800, saturation: 0.48, memory: 0.05, cpu: 0.2, disk: 0.55, throughputDrop: 0.28 };
      if (ctx.dependsOnRoot) return callerHit;
      return none;
    case "traffic_surge":
      if (ctx.isRoot) return { error: 0.045, p99: 900, saturation: 0.5, memory: 0.08, cpu: 0.42, disk: 0.03, throughputDrop: -0.4 };
      if (ctx.dependsOnRoot) return { ...callerHit, error: 0.03 };
      return none;
    default:
      if (ctx.isRoot) return callerHit;
      return none;
  }
}

function seriesFor(twin: DigitalTwin, service: string, rng: SeededRng, health?: ServiceHealth): SignalSeries[] {
  const current = health ?? healthFor(twin, service, new SeededRng(twin.seed + service.length));
  const recovered = !twin.fault.active && twin.applied.length > 0;
  const incident = recovered ? incidentHealth(twin, service) : current;
  const base = baseline(service);
  const signals: Array<[string, string, number, number, number]> = [
    ["error_rate", "ratio", base.errorRate, incident.errorRate, current.errorRate],
    ["p99_latency_ms", "ms", base.p99, incident.p99LatencyMs, current.p99LatencyMs],
    ["saturation", "ratio", base.saturation, incident.saturation, current.saturation],
    ["throughput", "rpm", base.throughput, incident.throughput, current.throughput],
    ["memory", "ratio", base.memory, incident.memory, current.memory],
    ["cpu", "ratio", base.cpu, incident.cpu, current.cpu],
  ];
  return signals.map(([signal, unit, baselineValue, incidentValue, recoveryValue]) => {
    const points: number[] = [];
    const jitter = signal.includes("latency") || signal === "throughput" ? 0.4 : 0.0004;
    for (let i = 0; i < SERIES_LEN; i += 1) {
      const value = i < 28 ? baselineValue : recovered && i >= 40 ? recoveryValue : incidentValue;
      points.push(Number(Math.max(0, value + rng.float(-jitter, jitter)).toFixed(4)));
    }
    return {
      service,
      signal,
      unit,
      baseline: baselineValue,
      points,
      windows: {
        baseline: [0, 27],
        incident: [28, recovered ? 39 : SERIES_LEN - 1],
        recovery: recovered ? [40, SERIES_LEN - 1] : null,
      },
    };
  });
}

function incidentHealth(twin: DigitalTwin, service: string): ServiceHealth {
  const active = cloneTwin(twin);
  active.fault.active = true;
  active.applied = [];
  return healthFor(active, service, new SeededRng(twin.seed + service.length + 17));
}

function metricsFromHealth(health: ServiceHealth, twin: DigitalTwin) {
  const base = baseline(health.service);
  const rows = [
    metric("error_rate", health.service, health.errorRate, "ratio", base.errorRate),
    metric("p99_latency_ms", health.service, health.p99LatencyMs, "ms", base.p99),
    metric("saturation", health.service, health.saturation, "ratio", base.saturation),
    metric("throughput", health.service, health.throughput, "rpm", base.throughput),
    metric("memory", health.service, health.memory, "ratio", base.memory),
    metric("cpu", health.service, health.cpu, "ratio", base.cpu),
    metric("disk", health.service, health.disk, "ratio", base.disk),
  ];
  if (twin.fault.faultClass === "cache_stampede" && (health.service.includes("cache") || health.service.includes("redis"))) {
    rows.push(metric("cache_hit_rate", health.service, twin.fault.active ? 0.12 : 0.93, "ratio", 0.93));
  }
  if (twin.fault.faultClass === "dependency_rate_limit" && health.service === twin.fault.parameters.dependency) {
    rows.push(metric("http_429_rate", health.service, twin.fault.active ? 0.34 : 0.002, "ratio", 0.002));
  }
  if (twin.fault.faultClass === "queue_backlog" && health.service === twin.fault.rootService) {
    rows.push(metric("queue_depth", health.service, twin.fault.active ? 18000 : 120, "count", 120));
  }
  if (twin.fault.faultClass === "traffic_surge" && health.service === twin.fault.rootService) {
    rows.push(metric("throughput", health.service, twin.fault.active ? 4200 : 1200, "rpm", 1200));
  }
  return rows;
}

function metric(name: string, service: string, value: number, unit: string, baselineValue: number) {
  return { name, service, value: Number(value.toFixed(4)), unit, baseline: baselineValue };
}

function logsFor(twin: DigitalTwin, health: ServiceHealth[]): LogLine[] {
  const root = twin.fault.rootService;
  const dep = String(twin.fault.parameters.dependency ?? "");
  const version = String(twin.fault.parameters.badVersion ?? twin.versions[root] ?? "1.0.0");
  const lines: LogLine[] = [];
  const push = (service: string, level: LogLine["level"], signature: string, message: string, idx: number) => {
    lines.push({
      id: `log_${twin.seed}_${idx}`,
      ts: twin.onsetIso,
      service,
      level,
      message,
      signature,
    });
  };

  if (!twin.fault.active) {
    push(root, "info", "recovery.ok", `${root} golden signals recovered after simulated remediation`, 0);
    return lines;
  }

  const signatures: Record<string, Array<[string, LogLine["level"], string, string]>> = {
    bad_deploy: [
      [root, "error", "deploy.exception", `${root} unhandled exception after version ${version} rollout`],
      [root, "error", "canary.split", `${root} canary error rate diverged from stable pool`],
    ],
    memory_leak: [
      [root, "error", "runtime.oom", `${root} OOMKilled after heap growth`],
      [root, "warn", "runtime.gc", `${root} GC pause with heap growth on version ${version}`],
    ],
    cache_stampede: [
      [`${root}-cache`, "warn", "cache.miss_storm", `cache hit rate collapsed; miss storm on ${root}-cache`],
      [dep || root, "error", "db.pool_wait", `${root} timeout waiting on datastore connection pool`],
    ],
    dependency_rate_limit: [
      [dep || root, "warn", "http.429", `${dep || root} returned HTTP 429 Too Many Requests`],
      [root, "error", "retry.amplification", `${root} retry amplification after dependency 429`],
    ],
    db_lock_contention: [
      [dep || root, "error", "db.lock_wait", `lock wait timeout on hot key in ${dep || root}`],
      [root, "warn", "db.contention", `${root} p99 inflated by lock contention`],
    ],
    queue_backlog: [
      [root, "warn", "queue.depth", `${root} queue depth high; consumer lag increasing`],
      [root, "error", "queue.saturation", `${root} worker saturation while backlog grows`],
    ],
    disk_exhaustion: [
      [root, "error", "disk.full", `${root} write error: disk exhaustion on primary volume`],
      [root, "warn", "disk.saturation", `${root} disk saturation above 95%`],
    ],
    cert_or_dns_failure: [
      [dep || root, "error", "tls.cert", `certificate verify failed talking to ${dep || root}`],
      [root, "error", "dns.failure", `${root} DNS resolution failure for dependency ${dep || root}`],
    ],
    traffic_surge: [
      [root, "warn", "traffic.surge", `${root} throughput surge above provisioned capacity`],
      [root, "warn", "capacity.saturation", `${root} saturation high during traffic surge`],
    ],
    config_drift: [
      [root, "error", "config.drift", `${root} config drift: required key missing after change ${version}`],
      [root, "error", "deploy.exception", `${root} error spike after configuration rollout`],
    ],
    unknown: [[root, "warn", "unknown.anomaly", `${root} unclassified anomaly`]],
  };

  (signatures[twin.fault.faultClass] ?? signatures.unknown).forEach((entry, idx) => {
    push(entry[0], entry[1], entry[2], entry[3], idx + 1);
  });

  for (const item of health.filter((row) => !row.healthy).slice(0, 3)) {
    push(item.service, "warn", "health.degraded", `${item.service} simulated health degraded errorRate=${item.errorRate}`, lines.length + 1);
  }
  return lines;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
