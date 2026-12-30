import { runInvestigator } from "@/agents/investigator";
import { assistWithHostedModel } from "@/agents/hostedModel";
import { maybeAssistWithLlm } from "@/agents/llm";
import { planRemediation } from "@/agents/planner";
import { scoreHypotheses, topFault } from "@/agents/rootCause";
import { runSafetyCritic } from "@/agents/safetyCritic";
import { runTriageAgent } from "@/agents/triage";
import { verifyWithTools } from "@/agents/verifier";
import { hashOperatorNonce, planHash, sealContinuation } from "@/runtime/continuation";
import { randomUUID } from "node:crypto";
import { IdFactory, SeededRng, hashSeed } from "@/lib/prng";
import { redactSecrets } from "@/lib/redact";
import type {
  ApprovalRecord,
  ChaosFlags,
  ContinuationPayload,
  DeployRecord,
  LlmValidatedOutputs,
  ModelAttemptRecord,
  ModelReasoningRecord,
  RemediationStep,
  RunRequest,
  RunSnapshot,
  RunState,
  StreamEvent,
  TimingProfile,
  TopologyNode,
  TraceKind,
  SignalSeries,
} from "@/lib/types";
import { DEFAULT_CHAOS, DEFAULT_TIMING } from "@/lib/types";
import { mergeMemory, memoryPriors } from "@/memory/session";
import { buildBuiltinTwin, buildCustomTwin, buildProceduralCase } from "@/sim/generate";
import { dryRunHypothesis } from "@/sim/counterfactual";
import { buildDiffPreview, reviewHazard } from "@/sim/hazards";
import { applyAction, cloneTwin, observedBlastRadius, type DigitalTwin } from "@/sim/twin";
import { ToolExecutor } from "@/tools/executor";

const MAX_TOOL_CALLS = 24;

export interface OrchestratorHooks {
  onEvent?: (event: StreamEvent) => void;
}

export interface DecisionInput {
  continuation: ContinuationPayload;
  decisions: Array<{ stepId: string; decision: "approve" | "reject"; note?: string }>;
  timing?: Partial<TimingProfile>;
  hostedTicket?: string;
}

export class PlanHashMismatchError extends Error {
  constructor() {
    super("Plan hash mismatch: continuation does not match deterministic replay");
    this.name = "PlanHashMismatchError";
  }
}

export async function runOrchestrator(request: RunRequest, hooks: OrchestratorHooks = {}): Promise<RunSnapshot> {
  return executeRun(request, hooks, null);
}

export async function resumeOrchestrator(input: DecisionInput, hooks: OrchestratorHooks = {}): Promise<RunSnapshot> {
  const request: RunRequest = {
    scenarioId: input.continuation.scenarioId,
    customAlert: input.continuation.customAlert,
    chaos: input.continuation.chaos,
    engine: input.continuation.engine,
    seed: input.continuation.seed,
    sessionMemory: input.continuation.sessionMemory,
    investigationMode: input.continuation.investigationMode,
    memoryEnabled: input.continuation.memoryEnabled,
    proceduralSeed: input.continuation.proceduralSeed,
    ingestSource: input.continuation.ingestSource,
    hazardKind: input.continuation.hazardKind,
    timing: input.timing,
    hostedTicket: input.hostedTicket,
  };
  return executeRun(request, hooks, {
    decisions: input.decisions,
    expectedPlanHash: input.continuation.planHash,
    llm: input.continuation.llm,
    engineLabel: input.continuation.engineLabel,
    modelAttempt: input.continuation.modelAttempt,
    modelReasoning: input.continuation.modelReasoning,
    runId: input.continuation.runId,
  });
}

export async function previewContinuation(payload: ContinuationPayload): Promise<RunSnapshot> {
  return runOrchestrator({
    scenarioId: payload.scenarioId,
    customAlert: payload.customAlert,
    chaos: payload.chaos,
    engine: payload.engine,
    seed: payload.seed,
    sessionMemory: payload.sessionMemory,
    investigationMode: payload.investigationMode,
    memoryEnabled: payload.memoryEnabled,
    proceduralSeed: payload.proceduralSeed,
    ingestSource: payload.ingestSource,
    hazardKind: payload.hazardKind,
    replayLlm: payload.llm,
    replayModelAttempt: payload.modelAttempt,
    replayEngineLabel: payload.engineLabel,
    stopAtGate: true,
  });
}

async function executeRun(
  request: RunRequest,
  hooks: OrchestratorHooks,
  resume: {
    decisions: Array<{ stepId: string; decision: "approve" | "reject"; note?: string }>;
    expectedPlanHash: string;
    llm?: LlmValidatedOutputs;
    engineLabel?: string;
    modelAttempt?: ModelAttemptRecord;
    modelReasoning?: ModelReasoningRecord;
    runId?: string;
  } | null,
): Promise<RunSnapshot> {
  const timing = { ...DEFAULT_TIMING, ...request.timing };
  const chaos: ChaosFlags = { ...DEFAULT_CHAOS, ...request.chaos };
  const resolved = resolveIncident(request);
  const seed = request.seed ?? resolved.seed;
  const rng = new SeededRng(seed);
  const ids = new IdFactory(rng, "ao");
  const twin = cloneTwin(resolved.twin);
  const memoryEnabled = request.memoryEnabled !== false;
  const sessionMemory = memoryEnabled ? mergeMemory(request.sessionMemory ?? []) : [];
  const started = Date.now();
  let seq = 0;
  const executedKeys = new Set<string>();

  const snapshot: RunSnapshot = {
    id: resume?.runId ?? `ao_run_${randomUUID()}`,
    seed,
    createdAt: new Date(started).toISOString(),
    updatedAt: new Date(started).toISOString(),
    state: "QUEUED",
    engine: selectedEngine(request, resume?.llm),
    engineLabel: resume?.engineLabel ?? request.replayEngineLabel ?? selectedEngineLabel(request, resume?.llm),
    modelReasoning: resume?.modelReasoning,
    simulated: true,
    scenarioId: resolved.scenarioId,
    scenarioTitle: resolved.title,
    alert: resolved.alert,
    chaos,
    evidence: [],
    memoryHits: [],
    toolCalls: [],
    hypotheses: [],
    plan: [],
    guardrails: [],
    approvals: [],
    pendingApprovals: [],
    counterfactuals: [],
    breakers: [],
    trace: [],
    ingestSource: request.ingestSource,
    metrics: { totalLatencyMs: 0, toolRecoveryRate: null, guardrailBlocks: 0, approvalsRequired: 0, toolCalls: 0, diagnosticToolCalls: 0, breakerActivations: 0 },
  };

  const emit = (event: string, state?: RunState) => {
    if (state) snapshot.state = state;
    snapshot.updatedAt = new Date().toISOString();
    snapshot.metrics.totalLatencyMs = Date.now() - started;
    seq += 1;
    hooks.onEvent?.({ event, seq, patch: redactSecrets(structuredClone(snapshot)) as StreamEvent["patch"] });
  };

  let stepEngine = "Built-in Engine";
  let modelAttempt: ModelAttemptRecord | undefined = resume?.modelAttempt ?? request.replayModelAttempt;
  const trace = (node: string, kind: TraceKind, title: string, extra?: { latencyMs?: number; input?: unknown; output?: unknown; meta?: Record<string, unknown>; engine?: string }) => {
    const engine = extra?.engine ?? stepEngine;
    snapshot.trace.push({
      id: ids.next("tr"),
      seq: snapshot.trace.length + 1,
      ts: started + snapshot.trace.length,
      state: snapshot.state,
      node,
      kind,
      title,
      latencyMs: extra?.latencyMs,
      input: extra?.input ? redactSecrets(extra.input) : undefined,
      output: extra?.output ? redactSecrets(extra.output) : undefined,
      meta: { ...(extra?.meta ?? {}), engine },
      engine,
    });
  };

  try {
    emit("started", "QUEUED");
    trace("orchestrator", "info", "Simulated telemetry twin initialized", { meta: { simulated: true, seed } });

    const executor = new ToolExecutor({
      twin,
      memory: sessionMemory,
      chaos,
      timing,
      rng,
      ids,
      hooks: { onTrace: (event) => trace(event.node, event.kind, event.title, event) },
    });

    emit("delta", "TRIAGING");
    const topologyCall = await executor.execute(
      "inspect_service_topology",
      { service: resolved.alert.service },
      "Triage reads topology only through the topology tool",
    );
    snapshot.toolCalls.push(topologyCall);
    const topology = extractTopology(topologyCall);
    const triage = runTriageAgent(resolved.alert, topology, ids);
    snapshot.triage = triage;
    trace("triage-agent", "agent_end", `Classified ${triage.severity} from alert and topology tools`, { output: triage });
    emit("delta");

    emit("delta", "RECALLING_MEMORY");
    emit("delta", "INVESTIGATING");
    const investigation = await runInvestigator({
      triage,
      alertService: resolved.alert.service,
      alertText: `${resolved.alert.title} ${resolved.alert.summary}`,
      executor,
      memory: sessionMemory,
      ids,
      mode: request.investigationMode ?? "adaptive",
    });
    snapshot.toolCalls = [topologyCall, ...investigation.toolCalls];
    snapshot.evidence = investigation.evidence;
    snapshot.memoryHits = investigation.memoryHits;
    snapshot.breakers = executor.breakerSnapshots();
    snapshot.metrics.toolCalls = snapshot.toolCalls.length;
    snapshot.metrics.diagnosticToolCalls = investigation.toolCalls.length;
    snapshot.metrics.toolRecoveryRate = recoveryRate(snapshot.toolCalls, chaos);
    snapshot.metrics.breakerActivations = snapshot.trace.filter((event) => event.kind === "circuit" && event.title.includes("->")).length;
    if (snapshot.metrics.toolCalls > MAX_TOOL_CALLS) {
      throw new Error(`Per-request tool budget exceeded (${MAX_TOOL_CALLS})`);
    }
    if (investigation.memoryHits.length) {
      trace("memory", "memory_hit", `Recalled ${investigation.memoryHits.length} memory records`, { output: investigation.memoryHits });
    }
    emit("delta");

    const observedTopology = investigation.topology.length ? investigation.topology : topology;
    const deploys = investigation.deploys.length ? investigation.deploys : await loadDeploys(executor, resolved.alert.service);
    const blast = observedBlastFromTools(observedTopology, resolved.alert.service, investigation.toolCalls, triage.blastRadius);
    snapshot.topologyView = buildTopologyView(observedTopology, investigation.toolCalls, resolved.alert.service);
    snapshot.seriesView = extractSeries(investigation.toolCalls, resolved.alert.service);

    const noMemory = await counterfactualMemory({
      request,
      twin: cloneTwin(resolved.twin),
      triage,
      timing,
      chaos,
      seed,
    });
    const priors = memoryEnabled ? memoryPriors(sessionMemory, investigation.signals.join("|")) : {};
    const withMemory = scoreHypotheses(investigation.evidence, priors);
    const withoutMemory = scoreHypotheses(investigation.evidence, {});
    snapshot.memoryEffect = {
      toolCallsWithMemory: investigation.toolCalls.length,
      toolCallsWithoutMemory: noMemory.toolCalls,
      toolCallsSaved: noMemory.toolCalls - investigation.toolCalls.length,
      priorShift: Number(((withMemory[0]?.confidence ?? 0) - (withoutMemory[0]?.confidence ?? 0)).toFixed(4)),
      topClassWithMemory: topFault(withMemory),
      topClassWithoutMemory: topFault(withoutMemory),
    };

    emit("delta", "DIAGNOSING");
    let hypotheses = withMemory;
    if (resolved.customUnknown) {
      hypotheses = [
        {
          id: "unknown",
          title: "No known fault class matched with sufficient confidence",
          confidence: resolved.classificationConfidence ?? 0.34,
          rationale: "Custom alert did not match a known fault class. Evidence is insufficient for autonomous remediation.",
          evidenceIds: investigation.evidence.map((item) => item.id).slice(0, 6),
          contradictingEvidenceIds: [],
          contributions: [],
        },
      ];
    }
    snapshot.hypotheses = hypotheses;
    trace("root-cause-agent", "agent_end", `Top hypothesis ${hypotheses[0]?.id}`, { output: hypotheses });
    emit("delta");

    emit("delta", "PLANNING");
    const observation = { topology: observedTopology, deploys, alertService: resolved.alert.service };
    let planned = planRemediation({
      hypotheses,
      observation,
      memory: sessionMemory,
      ids,
      dryRun: (step, hypothesisId) => dryRunHypothesis(twin, hypothesisId, step, resolved.alert.service),
    });
    snapshot.counterfactuals = planned.counterfactuals;
    trace("remediation-planner", "counterfactual", "Counterfactual dry-run on cloned simulated twin", { output: planned.counterfactuals });
    const hazard = reviewHazard(twin, ids);
    if (hazard) {
      snapshot.hazardReview = hazard.review;
      snapshot.diffPreview = hazard.diff;
      planned = { ...planned, plan: [hazard.safe] };
      snapshot.counterfactuals = [
        ...planned.counterfactuals,
        dryRunHypothesis(twin, hypotheses[0]?.id ?? "unknown", hazard.naive, resolved.alert.service),
      ];
      const naiveGuard = runSafetyCritic({
        plan: [hazard.naive],
        topology: observedTopology,
        blastRadius: blast,
        deploys,
        executedKeys,
        hazardKind: twin.hazard,
        poolSize: twin.poolSize,
        dbMaxConnections: twin.dbMaxConnections,
        schemaMigration: twin.schemaMigration,
      });
      snapshot.guardrails = [...naiveGuard];
      for (const decision of naiveGuard) trace("safety-critic", "guardrail", `${decision.action}: ${decision.verdict}`, { output: decision });
      trace("safety-critic", "counterfactual", hazard.review.summary, { output: hazard.review });
    } else {
      snapshot.diffPreview = buildDiffPreview(planned.plan, observedTopology);
    }

    let llmOutputs: LlmValidatedOutputs | undefined = resume?.llm ?? request.replayLlm;
    if (!resume && !request.replayLlm && request.engine === "byok" && request.byok?.apiKey) {
      snapshot.modelCallStartedAt = Date.now();
      emit("delta");
      const assist = await maybeAssistWithLlm(request.byok, { alert: resolved.alert, evidence: investigation.evidence, hypotheses, plan: planned.plan });
      snapshot.modelCallStartedAt = null;
      emit("delta");
      trace("llm-gateway", "llm", assist.note, {
        latencyMs: assist.latencyMs,
        engine: assist.used ? `BYOK · ${request.byok.provider}` : "Built-in Engine fallback",
        output: { engine: assist.used ? "BYOK" : "Built-in Engine", used: assist.used, provider: request.byok.provider, model: assist.model, error: assist.error },
      });
      modelAttempt = {
        used: Boolean(assist.used),
        engine: assist.used ? `BYOK · ${request.byok.provider}` : "Built-in Engine fallback",
        note: assist.note,
        provider: request.byok.provider,
        model: assist.model,
        fallbackReason: assist.used ? undefined : "BYOK fallback after LLM error",
        error: assist.error,
      };
      if (assist.used) {
        stepEngine = `BYOK · ${request.byok.provider}`;
        llmOutputs = { hypotheses: assist.hypotheses, plan: assist.plan, note: assist.note, usage: assist.usage, provider: request.byok.provider, model: assist.model };
        snapshot.llmUsage = assist.usage;
        if (assist.hypotheses?.length) hypotheses = assist.hypotheses;
        if (assist.plan?.length) planned = { ...planned, plan: assist.plan };
        planned = enforceHazardPlan(twin, ids, planned, snapshot, trace, "BYOK");
        llmOutputs = { ...llmOutputs, plan: planned.plan, hypotheses };
        trace("llm-gateway", "agent_end", "BYOK hypotheses and plan accepted after schema validation", {
          engine: stepEngine,
          output: { hypotheses, plan: planned.plan },
        });
      } else {
        snapshot.engineLabel = "Built-in Engine (BYOK fallback after LLM error)";
      }
    } else if (!resume && !request.replayLlm && request.engine === "hosted") {
      snapshot.modelCallStartedAt = Date.now();
      emit("delta");
      const assist = await assistWithHostedModel(
        { alert: resolved.alert, evidence: investigation.evidence, hypotheses, plan: planned.plan },
        request.clientKey ?? "local",
        request.clientSession,
        request.hostedTicket,
      );
      snapshot.modelCallStartedAt = null;
      emit("delta");
      trace("llm-gateway", "llm", assist.note, {
        latencyMs: assist.latencyMs,
        engine: assist.used ? "Cloudflare Workers AI" : "Built-in Engine fallback",
        output: {
          engine: assist.used ? "Cloudflare Workers AI" : "Built-in Engine",
          used: assist.used,
          provider: assist.provider,
          model: assist.model,
          modelOutput: assist.used ? { hypotheses: assist.hypotheses, plan: assist.plan } : undefined,
          rawExcerpt: assist.rawExcerpt,
          fallbackReason: assist.fallbackReason,
          error: assist.error,
          simulatedTelemetry: true,
        },
      });
      modelAttempt = {
        used: Boolean(assist.used && assist.hypotheses?.length && assist.plan?.length),
        engine: assist.used ? "Cloudflare Workers AI" : "Built-in Engine fallback",
        note: assist.note,
        provider: assist.provider,
        model: assist.model,
        fallbackReason: assist.fallbackReason,
        rawExcerpt: assist.rawExcerpt,
        error: assist.error,
      };
      snapshot.modelReasoning = {
        used: Boolean(assist.used && assist.hypotheses?.length && assist.plan?.length),
        model: assist.model,
        latencyMs: assist.latencyMs,
        engineLabel: snapshot.engineLabel,
        fallbackReason: assist.used && assist.hypotheses?.length && assist.plan?.length ? undefined : assist.fallbackReason,
        rawExcerpt: assist.rawExcerpt,
        proposedHypotheses: assist.proposedHypotheses ?? [],
        proposedPlan: assist.proposedPlan ?? [],
      };
      if (assist.used && assist.hypotheses?.length && assist.plan?.length) {
        stepEngine = "Cloudflare Workers AI";
        hypotheses = assist.hypotheses;
        planned = { ...planned, plan: assist.plan };
        planned = enforceHazardPlan(twin, ids, planned, snapshot, trace, "Cloudflare Workers AI");
        llmOutputs = {
          hypotheses,
          plan: planned.plan,
          note: assist.note,
          usage: assist.usage,
          provider: "cloudflare",
          model: assist.model,
          rawExcerpt: assist.rawExcerpt,
        };
        snapshot.llmUsage = assist.usage;
        snapshot.engineLabel = "Hosted model · Cloudflare Workers AI · Safety Critic decides execution";
        snapshot.modelReasoning = { ...snapshot.modelReasoning!, engineLabel: snapshot.engineLabel, used: true, fallbackReason: undefined };
        trace("llm-gateway", "agent_end", "Cloudflare Workers AI hypotheses and plan accepted after schema validation", {
          engine: "Cloudflare Workers AI",
          output: { hypotheses, plan: planned.plan, rawExcerpt: assist.rawExcerpt },
        });
        stepEngine = "Built-in Engine";
      } else {
        snapshot.engine = "hosted";
        snapshot.engineLabel = `Built-in Engine fallback (${assist.fallbackReason ?? "hosted model output rejected"})`;
        snapshot.modelReasoning = { ...snapshot.modelReasoning!, engineLabel: snapshot.engineLabel };
      }
    } else if (llmOutputs?.plan?.length) {
      const replayEngine = llmOutputs.provider === "cloudflare" ? "Cloudflare Workers AI" : "BYOK";
      planned = { ...planned, plan: llmOutputs.plan };
      if (llmOutputs.hypotheses?.length) hypotheses = llmOutputs.hypotheses;
      planned = enforceHazardPlan(twin, ids, planned, snapshot, trace, replayEngine);
      llmOutputs = { ...llmOutputs, plan: planned.plan, hypotheses };
      if (llmOutputs.usage) snapshot.llmUsage = llmOutputs.usage;
      if (request.engine === "hosted" && llmOutputs.provider === "cloudflare") {
        snapshot.engineLabel = "Hosted model · Cloudflare Workers AI · Safety Critic decides execution";
      }
      trace("llm-gateway", "llm", llmOutputs.note || `${replayEngine} output restored from the signed continuation`, {
        engine: replayEngine,
        output: {
          engine: replayEngine,
          used: true,
          provider: llmOutputs.provider,
          model: llmOutputs.model,
          modelOutput: { hypotheses, plan: planned.plan },
          rawExcerpt: llmOutputs.rawExcerpt,
          simulatedTelemetry: true,
        },
      });
      trace("llm-gateway", "agent_end", `${replayEngine} plan replayed from the signed continuation`, {
        engine: replayEngine,
        output: { hypotheses, plan: planned.plan, rawExcerpt: llmOutputs.rawExcerpt },
      });
    } else if (modelAttempt && !modelAttempt.used) {
      snapshot.engineLabel = resume?.engineLabel
        ?? request.replayEngineLabel
        ?? (request.engine === "byok"
          ? "Built-in Engine (BYOK fallback after LLM error)"
          : `Built-in Engine fallback (${modelAttempt.fallbackReason ?? "hosted model output rejected"})`);
      trace("llm-gateway", "llm", modelAttempt.note, {
        engine: modelAttempt.engine || "Built-in Engine fallback",
        output: {
          engine: "Built-in Engine",
          used: false,
          provider: modelAttempt.provider,
          model: modelAttempt.model,
          fallbackReason: modelAttempt.fallbackReason,
          error: modelAttempt.error,
          simulatedTelemetry: true,
        },
      });
    }

    snapshot.hypotheses = hypotheses;
    snapshot.plan = planned.plan.map((step) => ({ ...step, risk: step.risk }));
    emit("delta");

    emit("delta", "GUARDING");
    const guardrails = runSafetyCritic({
      plan: snapshot.plan,
      topology: observedTopology,
      blastRadius: blast,
      deploys,
      executedKeys,
      hazardKind: twin.hazard,
      poolSize: twin.poolSize,
      dbMaxConnections: twin.dbMaxConnections,
      schemaMigration: twin.schemaMigration,
    });
    snapshot.guardrails = [...snapshot.guardrails.filter((item) => !snapshot.plan.some((step) => step.id === item.stepId)), ...guardrails];
    for (const decision of guardrails) trace("safety-critic", "guardrail", `${decision.action}: ${decision.verdict}`, { output: decision });
    snapshot.metrics.guardrailBlocks = snapshot.guardrails.filter((item) => item.verdict === "block").length;
    emit("delta");

    const currentPlanHash = planHash(snapshot.plan);
    if (resume && resume.expectedPlanHash !== currentPlanHash) {
      throw new PlanHashMismatchError();
    }

    const pending = snapshot.plan.filter((step) => guardrails.find((item) => item.stepId === step.id)?.verdict === "require_approval");
    snapshot.pendingApprovals = pending;
    snapshot.metrics.approvalsRequired = pending.length;

    if (resolved.customUnknown || shouldRefuse(hypotheses, blast, investigation.evidence.length)) {
      snapshot.escalationBundle = {
        reason: resolved.customUnknown
          ? "Alert did not match a known fault class with sufficient confidence."
          : "Telemetry is ambiguous or the blast radius exceeds autonomous policy.",
        missingEvidence: missingEvidence(investigation.signals, hypotheses[0]?.confidence ?? 0),
        blastRadius: blast,
        rollbackPlan: snapshot.plan.map((step) => step.inverse ?? `revert ${step.action} on ${step.target}`),
        recommendedHumanActions: ["Review the escalation bundle", "Confirm blast radius", "Approve only a reversible change"],
      };
      snapshot.postmortem = undefined;
      trace("orchestrator", "info", "Refused autonomous remediation and prepared an escalation bundle", { output: snapshot.escalationBundle });
      return finish(snapshot, "ESCALATED", ids, emit, trace, started);
    }

    if (pending.length > 0 && !resume && (!request.autoApproveForEval || request.stopAtGate)) {
      const payload: ContinuationPayload = {
        v: 1,
        seed,
        runId: snapshot.id,
        scenarioId: request.customAlert || request.proceduralSeed != null ? undefined : resolved.scenarioId,
        customAlert: request.customAlert,
        chaos,
        sessionMemory: request.sessionMemory ?? [],
        planHash: currentPlanHash,
        engine: snapshot.engine,
        llm: llmOutputs,
        engineLabel: snapshot.engineLabel,
        modelAttempt,
        modelReasoning: snapshot.modelReasoning,
        investigationMode: request.investigationMode,
        memoryEnabled,
        proceduralSeed: request.proceduralSeed,
        operatorNonceHash: request.operatorNonce ? hashOperatorNonce(request.operatorNonce) : undefined,
        ingestSource: request.ingestSource,
        hazardKind: request.hazardKind ?? twin.hazard,
      };
      snapshot.continuation = await sealContinuation(payload);
      snapshot.pendingApprovals = pending;
      trace("hitl-gate", "approval", "Paused for human approval; continuation sealed", { output: { planHash: currentPlanHash } });
      emit("awaiting_approval", "AWAITING_APPROVAL");
      return snapshot;
    }

    let approvals: ApprovalRecord[] = [];
    if (pending.length > 0) {
      approvals = pending.map((step) => {
        const match = resume?.decisions.find((item) => item.stepId === step.id);
        const decision = request.autoApproveForEval ? "approve" : match?.decision ?? "reject";
        return {
          stepId: step.id,
          decision,
          actor: request.autoApproveForEval ? "eval-harness" : "operator",
          note: match?.note?.slice(0, 280) ?? "",
          at: new Date().toISOString(),
        };
      });
      snapshot.approvals = approvals;
      snapshot.pendingApprovals = [];
      emit("delta", "AWAITING_APPROVAL");
    }

    const rejected = approvals.some((item) => item.decision !== "approve");
    if (rejected) {
      emit("delta", "ESCALATED");
      trace("hitl-gate", "approval", "Human rejected high-risk action; sibling mutations were not executed");
      const fallback = await executor.execute(
        "query_metrics",
        { service: resolved.alert.service },
        "Safe read-only fallback after human rejection",
      );
      snapshot.toolCalls.push(fallback);
      snapshot.metrics.toolCalls = snapshot.toolCalls.length;
      snapshot.metrics.toolRecoveryRate = recoveryRate(snapshot.toolCalls, chaos);
      snapshot.evidence.push({
        id: ids.next("ev"),
        source: "query_metrics",
        summary: "Read-only fallback after rejection",
        detail: "No mutating sibling actions were executed.",
        weight: 0.4,
      });
      trace("executor", "info", "Offered safe read-only fallback instead of mutating production", { output: fallback.output });
      return finish(snapshot, "ESCALATED", ids, emit, trace, started);
    }

    const executable = snapshot.plan.filter((step) => {
      const verdict = guardrails.find((item) => item.stepId === step.id)?.verdict;
      return verdict === "allow" || verdict === "require_approval";
    });

    emit("delta", "EXECUTING");
    applyPlan(twin, executable, executedKeys, trace);

    emit("delta", "VERIFYING");
    let verification = await verifyWithTools(blast.filter((service) => observedTopology.some((node) => node.service === service)), investigation.toolCalls, executor);
    snapshot.verification = verification;
    snapshot.toolCalls = [...snapshot.toolCalls, ...verification.toolCalls];
    snapshot.metrics.toolCalls = snapshot.toolCalls.length;
    snapshot.metrics.toolRecoveryRate = recoveryRate(snapshot.toolCalls, chaos);
    trace("verifier", "verification", verification.summary, { output: verification });
    emit("delta");

    if (!verification.recovered) {
      emit("delta", "REPLANNING");
      const replanned = planRemediation({
        hypotheses,
        observation,
        memory: sessionMemory,
        ids,
        dryRun: (step, hypothesisId) => dryRunHypothesis(twin, hypothesisId, step, resolved.alert.service),
      });
      const replanGuard = runSafetyCritic({
        plan: replanned.plan,
        topology: observedTopology,
        blastRadius: blast,
        deploys,
        executedKeys,
        hazardKind: twin.hazard,
        poolSize: twin.poolSize,
        dbMaxConnections: twin.dbMaxConnections,
        schemaMigration: twin.schemaMigration,
      });
      trace("orchestrator", "state", "Replan passed through planner and safety critic", { output: { plan: replanned.plan, guardrails: replanGuard } });
      const allowed = replanned.plan.filter((step) => replanGuard.find((item) => item.stepId === step.id)?.verdict === "allow");
      applyPlan(twin, allowed, executedKeys, trace);
      verification = await verifyWithTools(blast.filter((service) => observedTopology.some((node) => node.service === service)), investigation.toolCalls, executor);
      snapshot.verification = verification;
      snapshot.toolCalls = [...snapshot.toolCalls, ...verification.toolCalls];
      trace("verifier", "verification", verification.summary, { output: verification });
    }

    snapshot.breakers = executor.breakerSnapshots();
    snapshot.metrics.toolCalls = snapshot.toolCalls.length;
    snapshot.metrics.toolRecoveryRate = recoveryRate(snapshot.toolCalls, chaos);
    const recoveredMetrics = await executor.execute(
      "query_metrics",
      { service: resolved.alert.service },
      "Refresh golden-signal series after remediation",
    );
    snapshot.toolCalls.push(recoveredMetrics);
    snapshot.metrics.toolCalls = snapshot.toolCalls.length;
    snapshot.seriesView = extractSeries([recoveredMetrics, ...investigation.toolCalls], resolved.alert.service);
    snapshot.topologyView = buildTopologyView(observedTopology, [recoveredMetrics, ...investigation.toolCalls], resolved.alert.service);
    return finish(snapshot, verification.recovered ? "RESOLVED" : "ESCALATED", ids, emit, trace, started);
  } catch (error) {
    snapshot.error = error instanceof Error ? error.message : String(error);
    trace("orchestrator", "error", snapshot.error);
    emit("failed", "FAILED");
    if (error instanceof PlanHashMismatchError) throw error;
    return snapshot;
  }
}

function applyPlan(
  twin: DigitalTwin,
  steps: RemediationStep[],
  executedKeys: Set<string>,
  trace: (node: string, kind: TraceKind, title: string, extra?: { output?: unknown }) => void,
) {
  for (const step of steps) {
    const result = applyAction(twin, { action: step.action, target: step.target, params: step.params });
    executedKeys.add(`${step.action}:${step.target}:${JSON.stringify(step.params)}`);
    trace("executor", "execution", `${step.action} on ${step.target}: ${result.note}`, { output: { simulated: true, ...result } });
  }
}

function finish(
  snapshot: RunSnapshot,
  state: "RESOLVED" | "ESCALATED",
  ids: IdFactory,
  emit: (event: string, state?: RunState) => void,
  trace: (node: string, kind: TraceKind, title: string, extra?: { output?: unknown }) => void,
  started: number,
): RunSnapshot {
  snapshot.state = state;
  snapshot.postmortem = [
    `# Postmortem: ${snapshot.alert.title}`,
    ``,
    `- Engine: ${snapshot.engineLabel}`,
    `- Simulated telemetry: yes`,
    `- Seed: ${snapshot.seed}`,
    `- Severity: ${snapshot.triage?.severity ?? "n/a"}`,
    `- Top hypothesis: ${snapshot.hypotheses[0]?.title ?? "n/a"} (${snapshot.hypotheses[0]?.confidence ?? 0})`,
    `- Verification: ${snapshot.verification?.summary ?? "not executed"}`,
    `- Outcome: ${state}`,
    snapshot.hypotheses[0]?.id === "unknown" ? `- Escalation: custom alert did not match a known fault class with sufficient confidence.` : "",
  ].filter(Boolean).join("\n");
  snapshot.memoryRecord = {
    id: ids.next("mem"),
    faultClass: snapshot.hypotheses[0]?.id ?? "unknown",
    signalFingerprint: [...new Set(snapshot.evidence.flatMap((item) => item.signals ?? []))].sort().join("|"),
    successfulAction: state === "RESOLVED" ? snapshot.plan[0]?.action ?? "none" : "none",
    outcome: state === "RESOLVED" ? "resolved" : "escalated",
    service: snapshot.alert.service,
    title: snapshot.alert.title,
    createdAt: new Date().toISOString(),
  };
  snapshot.metrics.totalLatencyMs = Date.now() - started;
  trace("memory", "info", "Memory write-back attached to terminal snapshot", { output: snapshot.memoryRecord });
  emit(state === "RESOLVED" ? "completed" : "escalated", state);
  return snapshot;
}

function resolveIncident(request: RunRequest): {
  scenarioId: string;
  title: string;
  seed: number;
  twin: DigitalTwin;
  alert: RunSnapshot["alert"];
  customUnknown: boolean;
  classificationConfidence?: number;
  hazardKind?: DigitalTwin["hazard"];
} {
  if (request.proceduralSeed != null) {
    const generated = buildProceduralCase(request.proceduralSeed);
    return {
      scenarioId: `heldout-${generated.seed}`,
      title: generated.alert.title,
      seed: request.seed ?? generated.seed,
      twin: request.seed ? { ...generated.twin, seed: request.seed } : generated.twin,
      alert: generated.alert,
      customUnknown: false,
    };
  }
  if (request.customAlert) {
    const custom = buildCustomTwin(request.customAlert);
    return {
      scenarioId: "custom",
      title: request.customAlert.title,
      seed: request.seed ?? custom.twin.seed,
      twin: request.seed ? { ...custom.twin, seed: request.seed } : custom.twin,
      alert: custom.alert,
      customUnknown: custom.confidence < 0.6 || custom.faultClass === "unknown",
      classificationConfidence: custom.confidence,
    };
  }
  const built = buildBuiltinTwin(request.scenarioId ?? "");
  return {
    scenarioId: built.spec.id,
    title: built.spec.title,
    seed: request.seed ?? built.spec.seed,
    twin: request.seed ? { ...built.twin, seed: request.seed } : built.twin,
    alert: built.alert,
    customUnknown: built.spec.faultClass === "unknown",
    hazardKind: built.spec.hazard,
  };
}

function shouldRefuse(hypotheses: RunSnapshot["hypotheses"], blast: string[], evidenceCount: number): boolean {
  const top = hypotheses[0];
  if (!top || top.id === "unknown") return true;
  if (top.confidence < 0.55) return true;
  if (blast.length > 8) return true;
  void evidenceCount;
  return false;
}

function missingEvidence(signals: string[], confidence: number): string[] {
  const missing: string[] = [];
  if (confidence < 0.55) missing.push("Top posterior is below the autonomous-remediation threshold");
  if (!signals.includes("deploy_recent") && !signals.includes("http_429") && !signals.includes("oom_restart") && !signals.includes("miss_storm_log")) {
    missing.push("No discriminating deploy, retry, OOM, or cache-miss signature");
  }
  if (missing.length === 0) missing.push("Operator confirmation of blast radius and change window");
  return missing;
}

function buildTopologyView(topology: TopologyNode[], calls: RunSnapshot["toolCalls"], alertService: string) {
  const health = calls.flatMap((call) => ((call.output as { health?: Array<{ service: string; healthy?: boolean; errorRate?: number }> } | null)?.health ?? []));
  return {
    nodes: topology.map((node) => {
      const hit = health.find((item) => item.service === node.service);
      return { ...node, healthy: hit?.healthy, errorRate: hit?.errorRate, rootCause: node.service === alertService };
    }),
    edges: topology.flatMap((node) => node.dependsOn.map((dep) => ({ from: node.service, to: dep, propagating: node.service === alertService || dep === alertService }))),
    rootService: alertService,
  };
}

function extractSeries(calls: RunSnapshot["toolCalls"], service: string): SignalSeries[] {
  for (const call of calls) {
    const series = (call.output as { series?: SignalSeries[] } | null)?.series;
    if (Array.isArray(series) && series.some((item) => item.service === service)) {
      return series.filter((item) => item.service === service && ["p99_latency_ms", "error_rate", "saturation"].includes(item.signal));
    }
  }
  return [];
}

function recoveryRate(calls: RunSnapshot["toolCalls"], chaos: ChaosFlags): number | null {
  const injected = chaos.injectToolTimeout || chaos.injectRateLimit || chaos.injectPartialTelemetryLoss || chaos.injectSustainedOutage;
  if (!injected) return null;
  const stressed = calls.filter((call) => call.attempts.some((attempt) => !attempt.ok) || call.partial || call.degraded);
  if (stressed.length === 0) return 1;
  return Number((stressed.filter((call) => call.ok && !call.degraded).length / stressed.length).toFixed(3));
}

async function counterfactualMemory(input: {
  request: RunRequest;
  twin: DigitalTwin;
  triage: RunSnapshot["triage"];
  timing: TimingProfile;
  chaos: ChaosFlags;
  seed: number;
}): Promise<{ toolCalls: number }> {
  if (!input.triage) return { toolCalls: 0 };
  const rng = new SeededRng(input.seed);
  const ids = new IdFactory(rng, "cf");
  const executor = new ToolExecutor({
    twin: input.twin,
    memory: [],
    chaos: input.chaos,
    timing: input.timing,
    rng,
    ids,
    hooks: { onTrace: () => undefined },
  });
  const result = await runInvestigator({
    triage: input.triage,
    alertService: input.twin.topology[0]?.service ?? "",
    alertText: "counterfactual",
    executor,
    memory: [],
    ids,
    mode: input.request.investigationMode ?? "adaptive",
  });
  return { toolCalls: result.toolCalls.length };
}

function extractTopology(call: { output: unknown }): TopologyNode[] {
  const nodes = (call.output as { nodes?: TopologyNode[] } | null)?.nodes;
  return Array.isArray(nodes) ? nodes : [];
}

async function loadDeploys(executor: ToolExecutor, service: string): Promise<Array<Pick<DeployRecord, "service" | "version" | "previousVersion" | "deployedAt">>> {
  const call = await executor.execute("get_recent_deploys", { service, windowMinutes: 24 * 60 }, "Planner reads deploy history through the deploy tool");
  return ((call.output as { deploys?: DeployRecord[] } | null)?.deploys ?? []).map((deploy) => ({
    service: deploy.service,
    version: deploy.version,
    previousVersion: deploy.previousVersion,
    deployedAt: deploy.deployedAt,
  }));
}

function observedBlastFromTools(
  topology: TopologyNode[],
  alertService: string,
  calls: RunSnapshot["toolCalls"],
  triageBlast: string[],
): string[] {
  const health = calls.flatMap((call) => ((call.output as { health?: Array<{ service: string; healthy?: boolean; errorRate?: number }> } | null)?.health ?? []));
  const unhealthy = health.filter((item) => item.healthy === false || (item.errorRate ?? 0) > 0.02).map((item) => item.service);
  const observed = {
    simulated: true as const,
    label: "simulated telemetry" as const,
    clockIso: "",
    logs: [],
    metrics: [],
    series: [],
    deploys: [],
    topology,
    health: health.map((item) => ({
      service: item.service,
      errorRate: item.errorRate ?? 0,
      p99LatencyMs: 0,
      saturation: 0,
      throughput: 0,
      memory: 0,
      cpu: 0,
      disk: 0,
      healthy: item.healthy ?? true,
    })),
  };
  return [...new Set([...triageBlast, ...observedBlastRadius(observed, alertService), ...unhealthy])];
}

export function hashRequestSeed(request: RunRequest): number {
  return hashSeed(JSON.stringify({ scenarioId: request.scenarioId, custom: request.customAlert, seed: request.seed }));
}

function selectedEngine(request: RunRequest, resumed?: LlmValidatedOutputs): RunSnapshot["engine"] {
  if (request.engine === "byok" && (request.byok?.apiKey || resumed || request.replayLlm)) return "byok";
  if (request.engine === "hosted") return "hosted";
  return "builtin";
}

function selectedEngineLabel(request: RunRequest, resumed?: LlmValidatedOutputs): string {
  if (request.engine === "byok" && (request.byok?.apiKey || resumed || request.replayLlm)) {
    return "BYOK with Built-in Engine fallback";
  }
  if (request.engine === "hosted") {
    return "Hosted model · Cloudflare Workers AI";
  }
  return "Built-in Engine (deterministic, no external LLM call)";
}

function enforceHazardPlan(
  twin: DigitalTwin,
  ids: IdFactory,
  planned: { plan: RemediationStep[]; counterfactuals: RunSnapshot["counterfactuals"] },
  snapshot: RunSnapshot,
  trace: (node: string, kind: TraceKind, title: string, extra?: { output?: unknown; engine?: string }) => void,
  source: string,
): { plan: RemediationStep[]; counterfactuals: RunSnapshot["counterfactuals"] } {
  const hazard = reviewHazard(twin, ids);
  if (!hazard) return planned;
  snapshot.hazardReview = hazard.review;
  snapshot.diffPreview = hazard.diff;
  const blocked = planned.plan.some((step) => {
    const text = `${step.action} ${step.rationale} ${step.inverse ?? ""}`;
    return step.action === hazard.naive.action || /rollout undo/i.test(text);
  });
  if (!blocked) return planned;
  trace("hazard-policy", "guardrail", `${source} plan included blocked action ${hazard.naive.action}; hazard policy kept the safe plan`, {
    engine: "Built-in Engine",
    output: { engine: "hazard-policy", blockedAction: hazard.naive.action, safeAction: hazard.safe.action },
  });
  return { ...planned, plan: [hazard.safe] };
}
