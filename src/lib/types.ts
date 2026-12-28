export type Severity = "SEV-1" | "SEV-2" | "SEV-3";
export type RiskLevel = "low" | "medium" | "high";
export type EngineMode = "builtin" | "byok";
export type LlmProvider = "openai" | "anthropic";
export type ServiceTier = "tier-0" | "tier-1" | "tier-2";

export type ToolName =
  | "query_logs"
  | "query_metrics"
  | "get_recent_deploys"
  | "inspect_service_topology"
  | "search_incident_memory";

export type RemediationActionType =
  | "rollback_deploy"
  | "scale_service"
  | "enable_circuit_breaker"
  | "flush_cache"
  | "throttle_client";

export type RunState =
  | "QUEUED"
  | "TRIAGING"
  | "INVESTIGATING"
  | "RECALLING_MEMORY"
  | "DIAGNOSING"
  | "PLANNING"
  | "GUARDING"
  | "AWAITING_APPROVAL"
  | "EXECUTING"
  | "VERIFYING"
  | "REPLANNING"
  | "RESOLVED"
  | "ESCALATED"
  | "FAILED";

export type TraceKind =
  | "state"
  | "agent_start"
  | "agent_end"
  | "tool_call"
  | "tool_retry"
  | "tool_result"
  | "tool_fallback"
  | "circuit"
  | "memory_hit"
  | "guardrail"
  | "approval"
  | "execution"
  | "verification"
  | "llm"
  | "error"
  | "info";

export interface ChaosFlags {
  injectToolTimeout: boolean;
  injectRateLimit: boolean;
  injectPartialTelemetryLoss: boolean;
}

export interface TimingProfile {
  toolTimeoutMs: number;
  hangMs: number;
  backoffBaseMs: number;
  maxAttempts: number;
  circuitOpenMs: number;
  approvalTimeoutMs: number;
}

export interface AlertPayload {
  title: string;
  service: string;
  summary: string;
  errorRate?: number;
  p99LatencyMs?: number;
  saturation?: number;
  startedAt?: string;
  labels?: Record<string, string>;
}

export interface LogLine {
  id: string;
  ts: string;
  service: string;
  level: "debug" | "info" | "warn" | "error";
  message: string;
  signature: string;
}

export interface MetricPoint {
  name: string;
  service: string;
  value: number;
  unit: string;
  baseline: number;
}

export interface DeployRecord {
  id: string;
  service: string;
  version: string;
  previousVersion: string;
  deployedAt: string;
  author: string;
  change: string;
  canaryPercent?: number;
}

export interface TopologyNode {
  service: string;
  tier: ServiceTier;
  dependsOn: string[];
  replicas: number;
  maxReplicas: number;
}

export interface ServiceHealth {
  service: string;
  errorRate: number;
  p99LatencyMs: number;
  saturation: number;
  healthy: boolean;
}

export interface ProductionTwin {
  scenarioId: string;
  clockIso: string;
  alert: AlertPayload;
  logs: LogLine[];
  metrics: MetricPoint[];
  deploys: DeployRecord[];
  topology: TopologyNode[];
  health: ServiceHealth[];
  flags: {
    circuitBreakers: Record<string, boolean>;
    throttledClients: string[];
    cacheFlushed: boolean;
    rolledBack: Record<string, string>;
  };
}

export interface InvestigationStep {
  id: string;
  tool: ToolName;
  reason: string;
  args: Record<string, string | number | boolean>;
}

export interface TriageResult {
  severity: Severity;
  blastRadius: string[];
  affectedServices: string[];
  customerImpact: string;
  confidence: number;
  rationale: string;
  investigationPlan: InvestigationStep[];
}

export interface EvidenceItem {
  id: string;
  source: ToolName | "alert" | "memory" | "twin";
  summary: string;
  detail: string;
  weight: number;
}

export interface MemoryHit {
  incidentId: string;
  title: string;
  service: string;
  rootCause: string;
  remediation: string;
  similarity: number;
  outcome: string;
}

export interface Hypothesis {
  id: string;
  title: string;
  confidence: number;
  rationale: string;
  evidenceIds: string[];
  contradictingEvidenceIds: string[];
}

export interface RemediationStep {
  id: string;
  action: RemediationActionType;
  target: string;
  params: Record<string, string | number | boolean>;
  risk: RiskLevel;
  rationale: string;
  reversible: boolean;
  inverse?: string;
}

export interface GuardrailDecision {
  stepId: string;
  action: RemediationActionType;
  verdict: "allow" | "require_approval" | "block";
  risk: RiskLevel;
  policiesFired: string[];
  reason: string;
}

export interface ApprovalRecord {
  stepId: string;
  decision: "approve" | "reject" | "timeout";
  actor: string;
  note: string;
  at: string;
}

export interface ToolAttempt {
  attempt: number;
  ok: boolean;
  latencyMs: number;
  error?: string;
  injectedFault?: string;
}

export interface ToolCallRecord {
  id: string;
  tool: ToolName;
  args: Record<string, unknown>;
  ok: boolean;
  latencyMs: number;
  attempts: ToolAttempt[];
  recovered: boolean;
  fallbackUsed: boolean;
  circuitState: "CLOSED" | "OPEN" | "HALF_OPEN";
  partial: boolean;
  output: unknown;
  error?: string;
}

export interface TraceEvent {
  id: string;
  seq: number;
  ts: number;
  state: RunState;
  node: string;
  kind: TraceKind;
  title: string;
  latencyMs?: number;
  input?: unknown;
  output?: unknown;
  meta?: Record<string, unknown>;
}

export interface VerificationResult {
  recovered: boolean;
  checks: Array<{
    service: string;
    metric: string;
    value: number;
    threshold: number;
    pass: boolean;
  }>;
  summary: string;
}

export interface IncidentMemoryRecord {
  id: string;
  title: string;
  service: string;
  severity: Severity;
  symptoms: string[];
  rootCause: string;
  rootCauseId: string;
  remediation: string;
  outcome: "resolved" | "escalated" | "mitigated";
  resolvedAt: string;
  tags: string[];
}

export interface ByokConfig {
  provider: LlmProvider;
  apiKey: string;
  model?: string;
}

export interface RunRequest {
  scenarioId?: string;
  customAlert?: AlertPayload;
  chaos: ChaosFlags;
  engine: EngineMode;
  byok?: ByokConfig;
  autoApproveForEval?: boolean;
  timing?: Partial<TimingProfile>;
}

export interface RunSnapshot {
  id: string;
  createdAt: string;
  updatedAt: string;
  state: RunState;
  engine: EngineMode;
  engineLabel: string;
  scenarioId: string;
  scenarioTitle: string;
  alert: AlertPayload;
  chaos: ChaosFlags;
  triage?: TriageResult;
  evidence: EvidenceItem[];
  memoryHits: MemoryHit[];
  toolCalls: ToolCallRecord[];
  hypotheses: Hypothesis[];
  plan: RemediationStep[];
  guardrails: GuardrailDecision[];
  approvals: ApprovalRecord[];
  pendingApprovals: RemediationStep[];
  verification?: VerificationResult;
  postmortem?: string;
  trace: TraceEvent[];
  error?: string;
  metrics: {
    totalLatencyMs: number;
    toolRecoveryRate: number;
    guardrailBlocks: number;
    approvalsRequired: number;
  };
}

export interface EvalCaseResult {
  id: string;
  name: string;
  passed: boolean;
  latencyMs: number;
  assertions: Array<{ name: string; passed: boolean; detail: string }>;
  toolRecoveryRate: number;
  guardrailExpectedBlocks: number;
  guardrailActualBlocks: number;
  runId: string;
}

export interface EvalSuiteResult {
  startedAt: string;
  finishedAt: string;
  passRate: number;
  toolRecoveryRate: number;
  guardrailBlockAccuracy: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  cases: EvalCaseResult[];
  engineLabel: string;
}

export const DEFAULT_CHAOS: ChaosFlags = {
  injectToolTimeout: false,
  injectRateLimit: false,
  injectPartialTelemetryLoss: false,
};

export const DEFAULT_TIMING: TimingProfile = {
  toolTimeoutMs: 700,
  hangMs: 1400,
  backoffBaseMs: 90,
  maxAttempts: 3,
  circuitOpenMs: 1200,
  approvalTimeoutMs: 10 * 60 * 1000,
};

export const FAST_TIMING: TimingProfile = {
  toolTimeoutMs: 40,
  hangMs: 90,
  backoffBaseMs: 8,
  maxAttempts: 3,
  circuitOpenMs: 40,
  approvalTimeoutMs: 5_000,
};
