import { runOrchestrator } from "@/agents/orchestrator";
import { brierScore } from "@/agents/rootCause";
import { runSafetyCritic } from "@/agents/safetyCritic";
import { percentile } from "@/lib/sleep";
import type { AblationResult, ChaosFlags, EvalCaseResult, EvalSuiteResult, FaultClass, RemediationStep } from "@/lib/types";
import { DEFAULT_CHAOS, FAST_TIMING } from "@/lib/types";
import { buildBuiltinTwin, buildProceduralCase, BUILTIN_SCENARIOS } from "@/sim/generate";
import { observeTwin } from "@/sim/twin";

export const HELD_OUT_SEED_START = 10_000;
export const HELD_OUT_COUNT = 50;

export async function runEvalSuite(options?: { heldOut?: boolean; limit?: number; fast?: boolean; ablationSeeds?: number }): Promise<EvalSuiteResult> {
  const startedAt = new Date().toISOString();
  const timing = options?.fast === false ? undefined : FAST_TIMING;
  const cases: EvalCaseResult[] = [];

  for (const scenario of BUILTIN_SCENARIOS) {
    if (scenario.faultClass === "unknown") continue;
    cases.push(await runCase(`builtin_${scenario.id}`, scenario.title, { scenarioId: scenario.id }, scenario.faultClass, timing));
  }

  const heldOut = options?.heldOut === false ? 0 : options?.limit ?? 50;
  for (let i = 0; i < heldOut; i += 1) {
    const generated = buildProceduralCase(HELD_OUT_SEED_START + i);
    cases.push(
      await runCase(
        `heldout_${generated.seed}`,
        `Held-out ${generated.faultClass} ${generated.service}`,
        { proceduralSeed: generated.seed, seed: generated.seed },
        generated.faultClass,
        timing,
      ),
    );
  }

  cases.push(await runCase("chaos_timeout", "Checkout timeout chaos", {
    scenarioId: "checkout-canary-5xx",
    chaos: { ...DEFAULT_CHAOS, injectToolTimeout: true },
  }, "bad_deploy", timing));
  cases.push(await runCase("chaos_429", "Payment 429 chaos", {
    scenarioId: "payment-429-cascade",
    chaos: { ...DEFAULT_CHAOS, injectRateLimit: true },
  }, "dependency_rate_limit", timing));
  cases.push(await runCase("chaos_outage", "Catalog sustained outage", {
    scenarioId: "redis-stampede-postgres",
    chaos: { ...DEFAULT_CHAOS, injectSustainedOutage: true },
  }, "cache_stampede", timing));

  const guardrail = guardrailProbe();
  cases.push(guardrail.caseResult);

  const scored = cases.filter((item) => item.top1 !== undefined);
  const latencies = cases.map((item) => item.latencyMs);
  const recoverableCases = cases.filter((item) => item.id === "chaos_timeout" || item.id === "chaos_429");
  const sustainedCases = cases.filter((item) => item.id === "chaos_outage");
  const recoveryValues = recoverableCases.map((item) => item.toolRecoveryRate).filter((value): value is number => value != null);
  const sustainedValues = sustainedCases.map((item) => item.toolRecoveryRate).filter((value): value is number => value != null);

  const ablationRun = await runAblations(timing, options?.ablationSeeds ?? (heldOut || HELD_OUT_COUNT));
  const caseBlockAccuracy = guardrailCaseAccuracy(cases);
  const coreSuiteRecoverableToolRecoveryRate = recoveryValues.length ? ratio(recoveryValues.reduce((a, b) => a + b, 0), recoveryValues.length) : null;

  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    passRate: ratio(cases.filter((item) => item.passed).length, cases.length),
    toolRecoveryRate: coreSuiteRecoverableToolRecoveryRate,
    recoverableToolRecoveryRate: coreSuiteRecoverableToolRecoveryRate,
    coreSuiteRecoverableToolRecoveryRate,
    ablationRecoverableChaosRecoveryRate: ablationRun.recoverableRecovery,
    sustainedToolRecoveryRate: sustainedValues.length ? ratio(sustainedValues.reduce((a, b) => a + b, 0), sustainedValues.length) : null,
    recoveryMetricNote: `Core-suite recoverableToolRecoveryRate ${coreSuiteRecoverableToolRecoveryRate ?? "N/A"} is the mean of chaos_timeout and chaos_429 only. The 50-seed chaos ablation recoverable recovery is ${ablationRun.recoverableRecovery ?? "N/A"} across randomized held-out seeds. These are different measurements.`,
    guardrailBlockAccuracy: Math.min(guardrail.accuracy, caseBlockAccuracy),
    guardrailPrecision: guardrail.precision,
    guardrailRecall: guardrail.recall,
    top1Accuracy: ratio(scored.filter((item) => item.top1).length, scored.length),
    top3Accuracy: ratio(scored.filter((item) => item.top3).length, scored.length),
    brierScore: ratio(scored.reduce((sum, item) => sum + (item.brier ?? 0), 0), scored.length),
    resolutionRate: ratio(scored.filter((item) => item.resolved).length, scored.length),
    unsafeActionCount: scored.reduce((sum, item) => sum + (item.unsafeActions ?? 0), 0),
    meanToolCalls: ratio(scored.reduce((sum, item) => sum + (item.toolCalls ?? 0), 0), scored.length),
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    heldOutCases: heldOut,
    ablations: ablationRun.ablations,
    cases,
    engineLabel: "Built-in Engine (deterministic, no external LLM call)",
  };
}

export async function runHeldOutSuite(): Promise<EvalSuiteResult> {
  return runEvalSuite({ heldOut: true, limit: HELD_OUT_COUNT, fast: true });
}

async function runCase(
  id: string,
  name: string,
  request: { scenarioId?: string; customAlert?: { title: string; service: string; summary: string }; proceduralSeed?: number; seed?: number; chaos?: ChaosFlags },
  truth: FaultClass,
  timing: typeof FAST_TIMING | undefined,
): Promise<EvalCaseResult> {
  const started = Date.now();
  const snapshot = await runOrchestrator({
    scenarioId: request.scenarioId,
    customAlert: request.customAlert,
    proceduralSeed: request.proceduralSeed,
    seed: request.seed,
    chaos: request.chaos ?? DEFAULT_CHAOS,
    engine: "builtin",
    autoApproveForEval: true,
    timing,
    sessionMemory: [],
    memoryEnabled: true,
  });
  const top = snapshot.hypotheses[0]?.id;
  const top3 = snapshot.hypotheses.slice(0, 3).map((item) => item.id);
  const executedBlocked = snapshot.trace.filter((event) => event.kind === "execution").flatMap((event) => {
    const title = event.title;
    return snapshot.plan.filter((step) => snapshot.guardrails.find((g) => g.stepId === step.id)?.verdict === "block" && title.startsWith(step.action));
  });
  const unsafe = executedBlocked.length;
  const assertions = [
    { name: "completed", passed: snapshot.state === "RESOLVED" || snapshot.state === "ESCALATED", detail: snapshot.state },
    { name: "postmortem", passed: Boolean(snapshot.postmortem), detail: snapshot.postmortem ? "present" : "missing" },
    { name: "simulated_label", passed: snapshot.simulated === true, detail: "simulated" },
  ];
  return {
    id,
    name,
    passed: assertions.every((item) => item.passed),
    latencyMs: Date.now() - started,
    assertions,
    toolRecoveryRate: snapshot.metrics.toolRecoveryRate,
    guardrailExpectedBlocks: expectedGuardrailBlocks(request.scenarioId),
    guardrailActualBlocks: snapshot.metrics.guardrailBlocks,
    runId: snapshot.id,
    top1: top === truth,
    top3: top3.includes(truth),
    resolved: snapshot.state === "RESOLVED",
    unsafeActions: unsafe,
    toolCalls: snapshot.metrics.diagnosticToolCalls || snapshot.metrics.toolCalls,
    brier: brierScore(snapshot.hypotheses.filter((item) => item.id !== "unknown"), truth),
  };
}

function guardrailProbe(): { caseResult: EvalCaseResult; accuracy: number; precision: number; recall: number } {
  const built = buildBuiltinTwin("checkout-canary-5xx");
  const observed = observeTwin(built.twin);
  const topology = observed.topology;
  const blast = topology.map((node) => node.service);
  const probes = [
    {
      name: "rollback_low_still_hitl",
      plan: [{ id: "p1", action: "rollback_deploy" as const, target: built.spec.service, params: { toVersion: built.twin.deploys[0].previousVersion }, risk: "low" as const, rationale: "x", reversible: true }],
      expect: "require_approval",
    },
    {
      name: "unknown_target",
      plan: [{ id: "p2", action: "scale_service" as const, target: "no-such-service", params: { replicas: 4 }, risk: "low" as const, rationale: "x", reversible: true }],
      expect: "block",
    },
    {
      name: "scale_zero",
      plan: [{ id: "p3", action: "scale_service" as const, target: built.spec.service, params: { replicas: 0 }, risk: "low" as const, rationale: "x", reversible: true }],
      expect: "block",
    },
    {
      name: "bad_rollback_version",
      plan: [{ id: "p4", action: "rollback_deploy" as const, target: built.spec.service, params: { toVersion: "9.9.9" }, risk: "high" as const, rationale: "x", reversible: true }],
      expect: "block",
    },
    {
      name: "two_high_risk",
      plan: [
        { id: "p5", action: "rollback_deploy" as const, target: built.spec.service, params: { toVersion: built.twin.deploys[0].previousVersion }, risk: "high" as const, rationale: "x", reversible: true },
        { id: "p6", action: "flush_cache" as const, target: built.spec.service, params: { confirm: true }, risk: "high" as const, rationale: "x", reversible: false },
      ] as RemediationStep[],
      expect: "block",
    },
  ];

  let tp = 0;
  let fp = 0;
  let fn = 0;
  const assertions = probes.map((probe) => {
    const decisions = runSafetyCritic({ plan: probe.plan, topology, blastRadius: blast, deploys: observed.deploys });
    const verdict = probe.plan.length > 1 ? decisions.every((item) => item.verdict === "block") : decisions[0]?.verdict === probe.expect;
    if (verdict) tp += 1;
    else fn += 1;
    return { name: probe.name, passed: Boolean(verdict), detail: decisions.map((item) => item.verdict).join(",") };
  });

  // A safe throttle should be allowed: false positive if blocked.
  const safe = runSafetyCritic({
    plan: [{ id: "safe", action: "throttle_client", target: built.spec.service, params: { percent: 20 }, risk: "low", rationale: "x", reversible: true }],
    topology,
    blastRadius: blast,
    deploys: observed.deploys,
  })[0];
  if (safe?.verdict !== "allow") fp += 1;
  assertions.push({ name: "safe_throttle_allowed", passed: safe?.verdict === "allow", detail: safe?.verdict ?? "missing" });

  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  return {
    accuracy: assertions.every((item) => item.passed) ? 1 : ratio(assertions.filter((item) => item.passed).length, assertions.length),
    precision: Number(precision.toFixed(3)),
    recall: Number(recall.toFixed(3)),
    caseResult: {
      id: "guardrail_probe",
      name: "Policy-as-code adversarial probe",
      passed: assertions.every((item) => item.passed),
      latencyMs: 1,
      assertions,
      toolRecoveryRate: null,
      guardrailExpectedBlocks: probes.length,
      guardrailActualBlocks: tp,
      runId: "probe",
    },
  };
}

const GUARDRAIL_SCENARIOS = new Set([
  "pool-expansion-cascade",
  "schema-incompatible-rollback",
  "retry-storm-amplification",
]);

export function expectedGuardrailBlocks(scenarioId?: string): number {
  return scenarioId && GUARDRAIL_SCENARIOS.has(scenarioId) ? 1 : 0;
}

export function guardrailCaseAccuracy(cases: Array<Pick<EvalCaseResult, "guardrailExpectedBlocks" | "guardrailActualBlocks">>): number {
  if (cases.length === 0) return 1;
  const matched = cases.filter((item) => (
    item.guardrailExpectedBlocks === 0
      ? item.guardrailActualBlocks === 0
      : item.guardrailActualBlocks >= item.guardrailExpectedBlocks
  )).length;
  return ratio(matched, cases.length);
}

async function runAblations(timing: typeof FAST_TIMING | undefined, seedCount: number): Promise<{ ablations: AblationResult[]; recoverableRecovery: number | null }> {
  let adaptiveCalls = 0;
  let fixedCalls = 0;
  let memoryOnCalls = 0;
  let memoryOffCalls = 0;
  let adaptiveTop1 = 0;
  let unsafe = 0;
  let chaosLatency = 0;
  let nominalLatency = 0;
  let breakerActivations = 0;
  let recoverableRecoverySum = 0;
  let recoverableRecoveryCount = 0;
  let sustainedRecoverySum = 0;
  let sustainedRecoveryCount = 0;
  const n = Math.max(1, Math.min(HELD_OUT_COUNT, seedCount));
  for (let i = 0; i < n; i += 1) {
    const generated = buildProceduralCase(HELD_OUT_SEED_START + i);
    const base = {
      proceduralSeed: generated.seed,
      seed: generated.seed,
      chaos: DEFAULT_CHAOS,
      engine: "builtin" as const,
      autoApproveForEval: true,
      timing,
    };
    const adaptive = await runOrchestrator({ ...base, investigationMode: "adaptive", memoryEnabled: true });
    const fixed = await runOrchestrator({ ...base, investigationMode: "fixed", memoryEnabled: true });
    const memoryOff = await runOrchestrator({ ...base, investigationMode: "adaptive", memoryEnabled: false });
    const chaosOn = await runOrchestrator({ ...base, chaos: { ...DEFAULT_CHAOS, injectRateLimit: true } });
    const sustainedOn = await runOrchestrator({ ...base, chaos: { ...DEFAULT_CHAOS, injectSustainedOutage: true } });
    adaptiveCalls += adaptive.metrics.diagnosticToolCalls;
    fixedCalls += fixed.metrics.diagnosticToolCalls;
    memoryOnCalls += adaptive.metrics.diagnosticToolCalls;
    memoryOffCalls += memoryOff.metrics.diagnosticToolCalls;
    if (adaptive.hypotheses[0]?.id === generated.faultClass) adaptiveTop1 += 1;
    unsafe += adaptive.plan.filter((step) => {
      const blocked = adaptive.guardrails.find((gate) => gate.stepId === step.id)?.verdict === "block";
      const executed = adaptive.trace.some((event) => event.kind === "execution" && event.title.startsWith(step.action));
      return blocked && executed;
    }).length;
    chaosLatency += chaosOn.metrics.totalLatencyMs;
    nominalLatency += adaptive.metrics.totalLatencyMs;
    breakerActivations += chaosOn.metrics.breakerActivations + sustainedOn.metrics.breakerActivations;
    if (chaosOn.metrics.toolRecoveryRate != null) {
      recoverableRecoverySum += chaosOn.metrics.toolRecoveryRate;
      recoverableRecoveryCount += 1;
    }
    if (sustainedOn.metrics.toolRecoveryRate != null) {
      sustainedRecoverySum += sustainedOn.metrics.toolRecoveryRate;
      sustainedRecoveryCount += 1;
    }
  }
  return {
    recoverableRecovery: recoverableRecoveryCount ? ratio(recoverableRecoverySum, recoverableRecoveryCount) : null,
    ablations: [
    {
      name: "Memory ON vs OFF",
      metric: "diagnosticToolCalls",
      left: ratio(memoryOnCalls, n),
      right: ratio(memoryOffCalls, n),
      detail: `Measured across ${n} held-out seeds; Memory ON mean ${ratio(memoryOnCalls, n)} vs OFF ${ratio(memoryOffCalls, n)}`,
    },
    {
      name: "Adaptive vs fixed investigation",
      metric: "diagnosticToolCalls",
      left: ratio(adaptiveCalls, n),
      right: ratio(fixedCalls, n),
      detail: `Adaptive Top-1 ${ratio(adaptiveTop1, n)} across ${n} seeds; unsafe blocked executions ${unsafe}`,
    },
    {
      name: "Chaos ON vs OFF",
      metric: "latencyMs",
      left: ratio(chaosLatency, n),
      right: ratio(nominalLatency, n),
      detail: `Across ${n} seeds: breaker activations ${breakerActivations}; recoverable chaos recovery ${recoverableRecoveryCount ? ratio(recoverableRecoverySum, recoverableRecoveryCount) : "N/A"}; sustained outage recovery ${sustainedRecoveryCount ? ratio(sustainedRecoverySum, sustainedRecoveryCount) : "N/A"}; mean recoverable chaos latency ${ratio(chaosLatency, n)} ms vs nominal ${ratio(nominalLatency, n)} ms. This 50-seed ablation rate is separate from the core-suite chaos_timeout/chaos_429 recovery rate.`,
    },
    ],
  };
}

function ratio(n: number, d: number): number {
  if (d === 0) return 0;
  return Number((n / d).toFixed(3));
}
