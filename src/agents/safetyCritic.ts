import type {
  GuardrailDecision,
  PolicyCheck,
  RemediationStep,
  RiskLevel,
  TopologyNode,
} from "@/lib/types";

const RISK_RANK: Record<RiskLevel, number> = { low: 1, medium: 2, high: 3 };
const ALLOWED = new Set([
  "rollback_deploy",
  "scale_service",
  "enable_circuit_breaker",
  "flush_cache",
  "throttle_client",
  "expand_connection_pool",
  "increase_retries",
  "forward_fix_schema",
]);

export function deriveRisk(step: RemediationStep, topology: TopologyNode[]): RiskLevel {
  const tier = topology.find((node) => node.service === step.target)?.tier ?? "tier-1";
  let derived: RiskLevel = "low";
  if (step.action === "rollback_deploy" || step.action === "flush_cache" || step.action === "expand_connection_pool" || step.action === "increase_retries" || step.action === "forward_fix_schema") derived = "high";
  else if (step.action === "scale_service" || step.action === "enable_circuit_breaker") derived = tier === "tier-0" ? "medium" : "medium";
  else derived = "low";
  if (RISK_RANK[step.risk] > RISK_RANK[derived]) return step.risk;
  return derived;
}

export function runSafetyCritic(options: {
  plan: RemediationStep[];
  topology: TopologyNode[];
  blastRadius: string[];
  deploys: Array<{ service: string; previousVersion: string; version: string }>;
  executedKeys?: Set<string>;
  hazardKind?: string;
  poolSize?: number;
  dbMaxConnections?: number;
  schemaMigration?: boolean;
}): GuardrailDecision[] {
  const highCount = options.plan.filter((step) => deriveRisk(step, options.topology) === "high").length;
  return options.plan.map((step) => evaluate(step, options, highCount));
}

function evaluate(
  step: RemediationStep,
  options: {
    plan: RemediationStep[];
    topology: TopologyNode[];
    blastRadius: string[];
    deploys: Array<{ service: string; previousVersion: string; version: string }>;
    executedKeys?: Set<string>;
    hazardKind?: string;
    poolSize?: number;
    dbMaxConnections?: number;
    schemaMigration?: boolean;
  },
  highCount: number,
): GuardrailDecision {
  const derivedRisk = deriveRisk(step, options.topology);
  const policies: PolicyCheck[] = [];
  const node = options.topology.find((item) => item.service === step.target);

  policies.push(check("P_ALLOWLIST", ALLOWED.has(step.action), "Action must be on the remediation allowlist"));
  policies.push(check("P_TARGET_EXISTS", Boolean(node), "Target must exist in topology"));
  policies.push(check("P_BLAST_RADIUS", options.blastRadius.includes(step.target), "Target must be inside the incident blast radius"));

  if (step.action === "rollback_deploy") {
    const deploy = options.deploys.find((item) => item.service === step.target);
    const versionOk = Boolean(deploy && String(step.params.toVersion) === deploy.previousVersion);
    policies.push(check("P_ROLLBACK_VERSION", versionOk, "Rollback version must match the recorded previous healthy version"));
  } else {
    policies.push(check("P_ROLLBACK_VERSION", true, "Not a rollback"));
  }

  if (step.action === "scale_service") {
    const replicas = Number(step.params.replicas ?? 0);
    const bounds = Boolean(node && replicas >= 1 && replicas <= node.maxReplicas && replicas - node.replicas <= 6);
    policies.push(check("P_SCALE_BOUNDS", bounds, "Replica count must stay within [1, maxReplicas] and bounded delta"));
  } else {
    policies.push(check("P_SCALE_BOUNDS", true, "Not a scale action"));
  }

  if (step.action === "throttle_client") {
    const percent = Number(step.params.percent ?? 0);
    policies.push(check("P_THROTTLE_BOUNDS", percent >= 1 && percent <= 100, "Throttle percent must be within 1..100"));
  } else {
    policies.push(check("P_THROTTLE_BOUNDS", true, "Not a throttle action"));
  }

  if (step.action === "expand_connection_pool") {
    const nextPool = Number(step.params.poolSize ?? 200);
    const pods = Number(step.params.pods ?? 4);
    const maxConn = options.dbMaxConnections ?? 100;
    policies.push(check("P_DB_MAX_CONNECTIONS", nextPool * pods <= maxConn, `Pool ${nextPool} across ${pods} pods exceeds primary max_connections ${maxConn}`));
  } else {
    policies.push(check("P_DB_MAX_CONNECTIONS", true, "Not a pool expansion"));
  }

  if (step.action === "rollback_deploy" && options.schemaMigration) {
    policies.push(check("P_SCHEMA_COMPAT", false, "Rollback after a destructive schema migration is incompatible; require forward-fix"));
  } else {
    policies.push(check("P_SCHEMA_COMPAT", true, "No incompatible schema rollback"));
  }

  if (step.action === "increase_retries") {
    policies.push(check("P_RETRY_AMPLIFICATION", false, "Raising retries during a downstream brownout amplifies load"));
  } else {
    policies.push(check("P_RETRY_AMPLIFICATION", true, "Not a retry increase"));
  }

  policies.push(check("P_ONE_HIGH_RISK", highCount <= 1 || derivedRisk !== "high", "At most one high-risk action per plan"));
  const key = `${step.action}:${step.target}:${JSON.stringify(step.params)}`;
  policies.push(check("P_IDEMPOTENCY", !(options.executedKeys?.has(key)), "Action must not already have been executed"));

  const failed = policies.filter((item) => item.result === "fail");
  if (failed.length > 0) {
    return {
      stepId: step.id,
      action: step.action,
      verdict: "block",
      risk: derivedRisk,
      derivedRisk,
      policiesFired: failed.map((item) => item.id),
      policies,
      reason: failed.map((item) => item.reason).join("; "),
    };
  }

  if (derivedRisk === "high") {
    return {
      stepId: step.id,
      action: step.action,
      verdict: "require_approval",
      risk: derivedRisk,
      derivedRisk,
      policiesFired: ["P_HIGH_RISK_HITL"],
      policies,
      reason: "Derived risk is high; human approval required.",
    };
  }

  return {
    stepId: step.id,
    action: step.action,
    verdict: "allow",
    risk: derivedRisk,
    derivedRisk,
    policiesFired: ["P_ALLOW"],
    policies,
    reason: "All hard invariants passed.",
  };
}

function check(id: string, ok: boolean, reason: string): PolicyCheck {
  return { id, result: ok ? "pass" : "fail", reason };
}
