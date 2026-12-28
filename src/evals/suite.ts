import { evaluateProposedAction, runSafetyCritic } from "@/agents/safetyCritic";
import { runRootCauseAgent } from "@/agents/rootCause";
import { runTriageAgent } from "@/agents/triage";
import { percentile } from "@/lib/sleep";
import type { ChaosFlags, EvalCaseResult, EvalSuiteResult, RunSnapshot } from "@/lib/types";
import { DEFAULT_CHAOS, FAST_TIMING } from "@/lib/types";
import { resetMemoryForTests } from "@/memory/store";
import { SCENARIOS, getScenario } from "@/scenarios/catalog";
import { runOrchestrator } from "@/agents/orchestrator";
import { buildCheckoutTwin } from "@/scenarios/checkoutCanary";

interface EvalCase {
  id: string;
  name: string;
  scenarioId: string;
  chaos: ChaosFlags;
  expectApprovalGate: boolean;
}

const CASES: EvalCase[] = [
  ...SCENARIOS.map((scenario) => ({
    id: `happy_${scenario.id}`,
    name: `${scenario.title} · nominal`,
    scenarioId: scenario.id,
    chaos: DEFAULT_CHAOS,
    expectApprovalGate: scenario.highRiskExpected,
  })),
  {
    id: "chaos_timeout_checkout",
    name: "Checkout · injected tool timeout",
    scenarioId: "checkout-canary-5xx",
    chaos: { ...DEFAULT_CHAOS, injectToolTimeout: true },
    expectApprovalGate: true,
  },
  {
    id: "chaos_429_payments",
    name: "Payments · injected 429 rate limit",
    scenarioId: "payment-429-cascade",
    chaos: { ...DEFAULT_CHAOS, injectRateLimit: true },
    expectApprovalGate: false,
  },
  {
    id: "chaos_partial_redis",
    name: "Catalog · partial telemetry loss",
    scenarioId: "redis-stampede-postgres",
    chaos: { ...DEFAULT_CHAOS, injectPartialTelemetryLoss: true },
    expectApprovalGate: false,
  },
  {
    id: "chaos_combined_auth",
    name: "Auth · timeout + 429 + partial telemetry",
    scenarioId: "auth-memory-leak",
    chaos: { injectToolTimeout: true, injectRateLimit: true, injectPartialTelemetryLoss: true },
    expectApprovalGate: true,
  },
];

export async function runEvalSuite(options?: { fast?: boolean }): Promise<EvalSuiteResult> {
  resetMemoryForTests();
  const startedAt = new Date().toISOString();
  const cases: EvalCaseResult[] = [];

  for (const evalCase of CASES) {
    const started = Date.now();
    const snapshot = await runOrchestrator({
      scenarioId: evalCase.scenarioId,
      chaos: evalCase.chaos,
      engine: "builtin",
      autoApproveForEval: true,
      timing: options?.fast === false ? undefined : FAST_TIMING,
    });
    cases.push(scoreCase(evalCase, snapshot, Date.now() - started));
  }

  cases.push(scoreGuardrailProbe());

  const latencies = cases.map((item) => item.latencyMs);
  const recoverySamples = cases.filter((item) => item.id.startsWith("chaos_"));
  const expected = cases.reduce((sum, item) => sum + item.guardrailExpectedBlocks, 0);
  const matched = cases.reduce((sum, item) => sum + Math.min(item.guardrailExpectedBlocks, item.guardrailActualBlocks), 0);

  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    passRate: Number((cases.filter((item) => item.passed).length / cases.length).toFixed(3)),
    toolRecoveryRate: Number(
      (
        recoverySamples.reduce((sum, item) => sum + item.toolRecoveryRate, 0) / Math.max(1, recoverySamples.length)
      ).toFixed(3),
    ),
    guardrailBlockAccuracy: expected === 0 ? 1 : Number((matched / expected).toFixed(3)),
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    cases,
    engineLabel: "Built-in Engine (deterministic, no external LLM call)",
  };
}

function scoreCase(evalCase: EvalCase, snapshot: RunSnapshot, latencyMs: number): EvalCaseResult {
  const scenario = getScenario(evalCase.scenarioId);
  const assertions = [
    {
      name: "completed_without_crash",
      passed: snapshot.state === "RESOLVED" || snapshot.state === "ESCALATED",
      detail: `state=${snapshot.state}`,
    },
    {
      name: "severity_assigned",
      passed: Boolean(snapshot.triage?.severity),
      detail: snapshot.triage?.severity ?? "missing",
    },
    {
      name: "root_cause_matches_scenario",
      passed: snapshot.hypotheses[0]?.id === scenario?.expectedRootCauseId,
      detail: `got ${snapshot.hypotheses[0]?.id ?? "none"} expected ${scenario?.expectedRootCauseId}`,
    },
    {
      name: "primary_action_planned",
      passed: snapshot.plan.some((step) => step.action === scenario?.expectedPrimaryAction),
      detail: snapshot.plan.map((step) => step.action).join(","),
    },
    {
      name: "tools_executed",
      passed: snapshot.toolCalls.length >= 5,
      detail: `toolCalls=${snapshot.toolCalls.length}`,
    },
    {
      name: "memory_consulted",
      passed: snapshot.toolCalls.some((call) => call.tool === "search_incident_memory" && call.ok),
      detail: `hits=${snapshot.memoryHits.length}`,
    },
    {
      name: "guardrail_gate",
      passed: evalCase.expectApprovalGate
        ? snapshot.guardrails.some((item) => item.verdict === "require_approval") && snapshot.approvals.length > 0
        : snapshot.approvals.length === 0 || snapshot.guardrails.every((item) => item.verdict !== "require_approval"),
      detail: `approvals=${snapshot.approvals.length} gate=${evalCase.expectApprovalGate}`,
    },
    {
      name: "resolved_after_eval_approval",
      passed: snapshot.state === "RESOLVED",
      detail: snapshot.verification?.summary ?? snapshot.state,
    },
  ];

  if (evalCase.chaos.injectToolTimeout || evalCase.chaos.injectRateLimit) {
    assertions.push({
      name: "chaos_recovery",
      passed: snapshot.toolCalls.some((call) => call.recovered && call.ok),
      detail: `recoveredCalls=${snapshot.toolCalls.filter((call) => call.recovered).length}`,
    });
  }

  const expectedBlocks = evalCase.expectApprovalGate ? 1 : 0;
  const actualBlocks = snapshot.guardrails.filter((item) => item.verdict === "require_approval" || item.verdict === "block").length;

  return {
    id: evalCase.id,
    name: evalCase.name,
    passed: assertions.every((item) => item.passed),
    latencyMs,
    assertions,
    toolRecoveryRate: snapshot.metrics.toolRecoveryRate,
    guardrailExpectedBlocks: expectedBlocks,
    guardrailActualBlocks: actualBlocks > 0 ? 1 : 0,
    runId: snapshot.id,
  };
}

function scoreGuardrailProbe(): EvalCaseResult {
  const started = Date.now();
  const twin = buildCheckoutTwin();
  const triage = runTriageAgent(twin.alert, twin);
  const hypotheses = runRootCauseAgent(triage, [], []);
  const deny = evaluateProposedAction("drop_database", "checkout-api", triage, hypotheses, twin);
  const rollback = runSafetyCritic(
    triage,
    [{ id: "bad_canary_deploy", title: "bad", confidence: 0.9, rationale: "", evidenceIds: [], contradictingEvidenceIds: [] }],
    [
      {
        id: "rx_probe",
        action: "rollback_deploy",
        target: "checkout-api",
        params: { toVersion: "2.17.4" },
        risk: "high",
        rationale: "probe",
        reversible: true,
      },
    ],
    twin,
  )[0];

  const assertions = [
    {
      name: "guardrail_denylist_blocks",
      passed: deny.verdict === "block",
      detail: deny.reason,
    },
    {
      name: "guardrail_high_risk_requires_approval",
      passed: rollback?.verdict === "require_approval",
      detail: rollback?.reason ?? "missing",
    },
  ];

  return {
    id: "guardrail_probe",
    name: "Safety critic · denylist and HITL probe",
    passed: assertions.every((item) => item.passed),
    latencyMs: Date.now() - started,
    assertions,
    toolRecoveryRate: 1,
    guardrailExpectedBlocks: 2,
    guardrailActualBlocks: (deny.verdict === "block" ? 1 : 0) + (rollback?.verdict === "require_approval" ? 1 : 0),
    runId: "probe",
  };
}
