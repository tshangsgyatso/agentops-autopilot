export type Severity = "SEV-1" | "SEV-2" | "SEV-3";
export type RiskLevel = "low" | "medium" | "high";
export type EngineMode = "builtin" | "byok" | "hosted";
export type LlmProvider = "openai" | "anthropic" | "openrouter" | "xai";
export type AssistProvider = LlmProvider | "cloudflare";
export type ServiceTier = "tier-0" | "tier-1" | "tier-2";

export type FaultClass =
  | "bad_deploy"
  | "memory_leak"
  | "cache_stampede"
  | "dependency_rate_limit"
  | "db_lock_contention"
  | "queue_backlog"
  | "disk_exhaustion"
  | "cert_or_dns_failure"
  | "traffic_surge"
  | "config_drift"
  | "unknown";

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
  | "throttle_client"
  | "expand_connection_pool"
  | "increase_retries"
  | "forward_fix_schema";

export type HazardKind = "pool_expansion" | "schema_rollback" | "retry_storm";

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
  | "counterfactual"
  | "llm"
  | "error"
  | "info";

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface ChaosFlags {
  injectToolTimeout: boolean;
  injectRateLimit: boolean;
  injectPartialTelemetryLoss: boolean;
  injectSustainedOutage: boolean;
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

export interface SignalSeries {
  service: string;
  signal: string;
  unit: string;
  baseline: number;
  points: number[];
  windows?: {
    baseline: [number, number];
    incident: [number, number];
    recovery: [number, number] | null;
  };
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
  throughput: number;
  memory: number;
  cpu: number;
  disk: number;
  healthy: boolean;
}

export interface ObservedTelemetry {
  simulated: true;
  label: "simulated telemetry";
  clockIso: string;
  logs: LogLine[];
  metrics: MetricPoint[];
  series: SignalSeries[];
  deploys: DeployRecord[];
  topology: TopologyNode[];
  health: ServiceHealth[];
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
  degraded?: boolean;
  signals?: string[];
}

export interface MemoryRecord {
  id: string;
  faultClass: FaultClass;
  signalFingerprint: string;
  successfulAction: RemediationActionType | "none";
  outcome: "resolved" | "escalated" | "failed";
  service: string;
  title: string;
  createdAt: string;
}

export interface MemoryHit {
  incidentId: string;
  title: string;
  service: string;
  rootCause: string;
  remediation: string;
  similarity: number;
  outcome: string;
  faultClass: FaultClass;
}

export interface SignalContribution {
  signal: string;
  logOdds: number;
  present: boolean;
}

export interface Hypothesis {
  id: FaultClass;
  title: string;
  confidence: number;
  rationale: string;
  evidenceIds: string[];
  contradictingEvidenceIds: string[];
  contributions: SignalContribution[];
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
  predictedRecovery?: number;
  safetyFactor?: number;
  score?: number;
}

export interface PolicyCheck {
  id: string;
  result: "pass" | "fail";
  reason: string;
}

export interface GuardrailDecision {
  stepId: string;
  action: RemediationActionType;
  verdict: "allow" | "require_approval" | "block";
  risk: RiskLevel;
  derivedRisk: RiskLevel;
  policiesFired: string[];
  policies: PolicyCheck[];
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

export interface BreakerSnapshot {
  tool: ToolName;
  state: CircuitState;
  failures: number;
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
  circuitState: CircuitState;
  partial: boolean;
  degraded: boolean;
  output: unknown;
  error?: string;
  reason?: string;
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
  engine?: string;
}

export interface MetricDelta {
  service: string;
  metric: string;
  before: number;
  after: number;
  delta: number;
  threshold: number;
  pass: boolean;
}

export interface VerificationResult {
  recovered: boolean;
  checks: MetricDelta[];
  summary: string;
}

export interface CounterfactualResult {
  hypothesisId: FaultClass;
  action: RemediationActionType;
  target: string;
  predictedRecovery: number;
  beforeError: number;
  afterError: number;
}

export interface MemoryEffect {
  toolCallsWithMemory: number;
  toolCallsWithoutMemory: number;
  toolCallsSaved: number;
  priorShift: number;
  topClassWithMemory: FaultClass;
  topClassWithoutMemory: FaultClass;
}

export interface ByokConfig {
  provider: LlmProvider;
  apiKey: string;
  model?: string;
}

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  neurons?: number;
  billing?: "free-allocation" | "byok-estimate";
}

export interface LlmValidatedOutputs {
  hypotheses?: Hypothesis[];
  plan?: RemediationStep[];
  note: string;
  usage?: LlmUsage;
  provider?: AssistProvider;
  model?: string;
  rawExcerpt?: string;
}

export interface ModelAttemptRecord {
  used: boolean;
  engine: string;
  note: string;
  provider?: string;
  model?: string;
  fallbackReason?: string;
  rawExcerpt?: string;
  error?: string;
}

export interface ModelProposalHypothesis {
  id: string;
  title: string;
  confidence: number | null;
  rationale: string;
}

export interface ModelProposalStep {
  action: string;
  target: string;
  rationale: string;
}

export interface ModelReasoningRecord {
  used: boolean;
  model: string;
  latencyMs: number;
  engineLabel: string;
  fallbackReason?: string;
  rawExcerpt?: string;
  proposedHypotheses: ModelProposalHypothesis[];
  proposedPlan: ModelProposalStep[];
}

export interface EscalationBundle {
  reason: string;
  missingEvidence: string[];
  blastRadius: string[];
  rollbackPlan: string[];
  recommendedHumanActions: string[];
}

export interface HazardReview {
  kind: HazardKind;
  naiveAction: RemediationActionType;
  naiveTarget: string;
  verdict: "block" | "require_approval" | "steer";
  summary: string;
  predictedImpact: string;
  rollbackCommand: string;
}

export interface DiffPreview {
  path: string;
  before: string;
  after: string;
  unified: string;
  rollbackCommand: string;
  commandLabel?: string;
  blockedAction?: string;
}

export interface TopologyView {
  nodes: Array<TopologyNode & { healthy?: boolean; errorRate?: number; rootCause?: boolean }>;
  edges: Array<{ from: string; to: string; propagating?: boolean }>;
  rootService?: string;
}

export interface RunRequest {
  scenarioId?: string;
  customAlert?: AlertPayload;
  chaos: ChaosFlags;
  engine: EngineMode;
  byok?: ByokConfig;
  clientKey?: string;
  clientSession?: string;
  hostedTicket?: string;
  replayLlm?: LlmValidatedOutputs;
  replayModelAttempt?: ModelAttemptRecord;
  replayEngineLabel?: string;
  seed?: number;
  sessionMemory?: MemoryRecord[];
  autoApproveForEval?: boolean;
  timing?: Partial<TimingProfile>;
  investigationMode?: "adaptive" | "fixed";
  memoryEnabled?: boolean;
  proceduralSeed?: number;
  stopAtGate?: boolean;
  operatorNonce?: string;
  ingestSource?: string;
  hazardKind?: HazardKind;
}

export interface RunSnapshot {
  id: string;
  seed: number;
  createdAt: string;
  updatedAt: string;
  state: RunState;
  engine: EngineMode;
  engineLabel: string;
  simulated: true;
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
  counterfactuals: CounterfactualResult[];
  breakers: BreakerSnapshot[];
  verification?: VerificationResult;
  memoryEffect?: MemoryEffect;
  memoryRecord?: MemoryRecord;
  continuation?: string;
  postmortem?: string;
  trace: TraceEvent[];
  error?: string;
  ingestSource?: string;
  escalationBundle?: EscalationBundle;
  hazardReview?: HazardReview;
  diffPreview?: DiffPreview;
  topologyView?: TopologyView;
  seriesView?: SignalSeries[];
  llmUsage?: LlmUsage;
  modelReasoning?: ModelReasoningRecord;
  modelCallStartedAt?: number | null;
  metrics: {
    totalLatencyMs: number;
    toolRecoveryRate: number | null;
    guardrailBlocks: number;
    approvalsRequired: number;
    toolCalls: number;
    diagnosticToolCalls: number;
    breakerActivations: number;
  };
}

export interface StreamEvent {
  event: string;
  seq: number;
  patch: Partial<RunSnapshot> & Record<string, unknown>;
}

export interface ContinuationPayload {
  v: 1;
  seed: number;
  runId?: string;
  scenarioId?: string;
  customAlert?: AlertPayload;
  chaos: ChaosFlags;
  sessionMemory: MemoryRecord[];
  planHash: string;
  engine: EngineMode;
  llm?: LlmValidatedOutputs;
  engineLabel?: string;
  modelAttempt?: ModelAttemptRecord;
  modelReasoning?: ModelReasoningRecord;
  investigationMode?: "adaptive" | "fixed";
  memoryEnabled?: boolean;
  proceduralSeed?: number;
  operatorNonceHash?: string;
  ingestSource?: string;
  hazardKind?: HazardKind;
}

export interface EvalCaseResult {
  id: string;
  name: string;
  passed: boolean;
  latencyMs: number;
  assertions: Array<{ name: string; passed: boolean; detail: string }>;
  toolRecoveryRate: number | null;
  guardrailExpectedBlocks: number;
  guardrailActualBlocks: number;
  runId: string;
  top1?: boolean;
  top3?: boolean;
  resolved?: boolean;
  unsafeActions?: number;
  toolCalls?: number;
  brier?: number;
}

export interface AblationResult {
  name: string;
  metric: string;
  left: number;
  right: number;
  detail: string;
}

export interface EvalSuiteResult {
  startedAt: string;
  finishedAt: string;
  passRate: number;
  toolRecoveryRate: number | null;
  recoverableToolRecoveryRate: number | null;
  coreSuiteRecoverableToolRecoveryRate: number | null;
  ablationRecoverableChaosRecoveryRate: number | null;
  sustainedToolRecoveryRate: number | null;
  recoveryMetricNote: string;
  guardrailBlockAccuracy: number;
  guardrailPrecision: number;
  guardrailRecall: number;
  top1Accuracy: number;
  top3Accuracy: number;
  brierScore: number;
  resolutionRate: number;
  unsafeActionCount: number;
  meanToolCalls: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  heldOutCases: number;
  ablations: AblationResult[];
  cases: EvalCaseResult[];
  engineLabel: string;
  constructionNote: string;
  limitsNote: string;
  hardCaseSummary: string;
}

export const DEFAULT_CHAOS: ChaosFlags = {
  injectToolTimeout: false,
  injectRateLimit: false,
  injectPartialTelemetryLoss: false,
  injectSustainedOutage: false,
};

export const DEFAULT_TIMING: TimingProfile = {
  toolTimeoutMs: 700,
  hangMs: 1400,
  backoffBaseMs: 90,
  maxAttempts: 3,
  circuitOpenMs: 250,
  approvalTimeoutMs: 10 * 60 * 1000,
};

export const FAST_TIMING: TimingProfile = {
  toolTimeoutMs: 40,
  hangMs: 90,
  backoffBaseMs: 8,
  maxAttempts: 3,
  circuitOpenMs: 30,
  approvalTimeoutMs: 5_000,
};

export const BUILTIN_SERVICE_NAMES = [
  "checkout-api",
  "payments-gateway",
  "card-processor",
  "catalog-api",
  "auth-service",
  "redis-catalog",
  "postgres-catalog",
];
