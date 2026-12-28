import { runInvestigatorAgent } from "@/agents/investigator";
import { maybeAssistWithLlm } from "@/agents/llm";
import { executeRemediation } from "@/agents/remediator";
import { runRemediationPlanner } from "@/agents/remediation";
import { runRootCauseAgent } from "@/agents/rootCause";
import { runSafetyCritic } from "@/agents/safetyCritic";
import { runTriageAgent } from "@/agents/triage";
import { runVerifier } from "@/agents/verifier";
import { createId } from "@/lib/ids";
import { redactSecrets } from "@/lib/redact";
import type {
  ApprovalRecord,
  ChaosFlags,
  EngineMode,
  EvidenceItem,
  GuardrailDecision,
  Hypothesis,
  MemoryHit,
  ProductionTwin,
  RemediationStep,
  RunRequest,
  RunSnapshot,
  RunState,
  TimingProfile,
  ToolCallRecord,
  TraceEvent,
  TraceKind,
  TriageResult,
  VerificationResult,
} from "@/lib/types";
import { DEFAULT_CHAOS, DEFAULT_TIMING } from "@/lib/types";
import { rememberIncident } from "@/memory/store";
import { cloneTwin, resolveTwin } from "@/scenarios/catalog";
import { ToolExecutor } from "@/tools/executor";

export interface OrchestratorHooks {
  onUpdate?: (snapshot: RunSnapshot) => void;
  waitForApproval?: (pending: RemediationStep[], snapshot: RunSnapshot) => Promise<ApprovalRecord[]>;
}

interface MutableRun {
  snapshot: RunSnapshot;
  twin: ProductionTwin;
  timing: TimingProfile;
  seq: number;
  started: number;
}

export async function runOrchestrator(request: RunRequest, hooks: OrchestratorHooks = {}): Promise<RunSnapshot> {
  const timing: TimingProfile = { ...DEFAULT_TIMING, ...request.timing };
  const chaos: ChaosFlags = { ...DEFAULT_CHAOS, ...request.chaos };
  const resolved = resolveTwin(request.scenarioId, request.customAlert);
  const twin = cloneTwin(resolved.twin);
  const engine: EngineMode = request.engine === "byok" && request.byok?.apiKey ? "byok" : "builtin";

  const run: MutableRun = {
    timing,
    twin,
    seq: 0,
    started: Date.now(),
    snapshot: {
      id: createId("run"),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      state: "QUEUED",
      engine,
      engineLabel:
        engine === "byok"
          ? `BYOK ${request.byok?.provider ?? "llm"} with Built-in Engine fallback`
          : "Built-in Engine (deterministic, no external LLM call)",
      scenarioId: resolved.scenarioId,
      scenarioTitle: resolved.title,
      alert: twin.alert,
      chaos,
      evidence: [],
      memoryHits: [],
      toolCalls: [],
      hypotheses: [],
      plan: [],
      guardrails: [],
      approvals: [],
      pendingApprovals: [],
      trace: [],
      metrics: { totalLatencyMs: 0, toolRecoveryRate: 0, guardrailBlocks: 0, approvalsRequired: 0 },
    },
  };

  const emit = (state?: RunState) => {
    if (state) run.snapshot.state = state;
    run.snapshot.updatedAt = new Date().toISOString();
    run.snapshot.metrics.totalLatencyMs = Date.now() - run.started;
    hooks.onUpdate?.(structuredClone(run.snapshot));
  };

  const trace = (
    node: string,
    kind: TraceKind,
    title: string,
    extra?: Partial<Pick<TraceEvent, "latencyMs" | "input" | "output" | "meta">>,
  ) => {
    run.seq += 1;
    run.snapshot.trace.push({
      id: createId("tr"),
      seq: run.seq,
      ts: Date.now(),
      state: run.snapshot.state,
      node,
      kind,
      title,
      latencyMs: extra?.latencyMs,
      input: extra?.input ? redactSecrets(extra.input) : undefined,
      output: extra?.output ? redactSecrets(extra.output) : undefined,
      meta: extra?.meta,
    });
    emit();
  };

  try {
    trace("orchestrator", "state", "Run accepted", {
      input: { scenarioId: resolved.scenarioId, chaos, engine: run.snapshot.engineLabel },
    });

    emit("TRIAGING");
    const triageStarted = Date.now();
    trace("triage-agent", "agent_start", "Triage Agent classifying severity and blast radius", {
      input: twin.alert,
    });
    let triage: TriageResult = runTriageAgent(twin.alert, twin);
    trace("triage-agent", "agent_end", `Classified ${triage.severity}`, {
      latencyMs: Date.now() - triageStarted,
      output: triage,
    });
    run.snapshot.triage = triage;

    emit("INVESTIGATING");
    trace("investigator-agent", "agent_start", "Investigator Agent executing tool plan", {
      input: triage.investigationPlan,
    });
    const executor = new ToolExecutor({
      twin,
      chaos,
      timing,
      hooks: {
        onTrace: (event) => trace(event.node, event.kind, event.title, event),
      },
    });
    const investigation = await runInvestigatorAgent(triage, executor);
    run.snapshot.toolCalls = investigation.toolCalls;
    run.snapshot.evidence = investigation.evidence;
    run.snapshot.metrics.toolRecoveryRate = toolRecoveryRate(investigation.toolCalls);
    trace("investigator-agent", "agent_end", `Collected ${investigation.evidence.length} evidence items`, {
      output: { toolCalls: investigation.toolCalls.length, evidence: investigation.evidence.length },
    });

    emit("RECALLING_MEMORY");
    run.snapshot.memoryHits = investigation.memoryHits;
    if (investigation.memoryHits.length > 0) {
      trace("memory", "memory_hit", `Recalled ${investigation.memoryHits.length} similar incidents`, {
        output: investigation.memoryHits,
      });
    } else {
      trace("memory", "info", "No incident-memory hits above similarity threshold");
    }

    emit("DIAGNOSING");
    const diagnoseStarted = Date.now();
    trace("root-cause-agent", "agent_start", "Root-Cause Agent ranking hypotheses");
    let hypotheses = runRootCauseAgent(triage, investigation.evidence, investigation.memoryHits);
    trace("root-cause-agent", "agent_end", `Top hypothesis ${hypotheses[0]?.id ?? "none"}`, {
      latencyMs: Date.now() - diagnoseStarted,
      output: hypotheses,
    });
    run.snapshot.hypotheses = hypotheses;

    emit("PLANNING");
    const planStarted = Date.now();
    trace("remediation-planner", "agent_start", "Remediation Planner drafting actions");
    let plan = runRemediationPlanner(triage, hypotheses, twin);
    trace("remediation-planner", "agent_end", `Proposed ${plan.length} actions`, {
      latencyMs: Date.now() - planStarted,
      output: plan,
    });

    if (engine === "byok") {
      const assist = await maybeAssistWithLlm(request.byok, {
        alert: twin.alert,
        triage,
        evidence: investigation.evidence,
        memoryHits: investigation.memoryHits,
        hypotheses,
        plan,
      });
      trace("llm-gateway", "llm", assist.note, {
        latencyMs: assist.latencyMs,
        output: { used: assist.used, provider: assist.provider, model: assist.model, error: assist.error },
      });
      if (assist.used) {
        if (assist.triage?.severity) triage = { ...triage, ...assist.triage, investigationPlan: triage.investigationPlan };
        if (assist.hypotheses?.length) hypotheses = assist.hypotheses;
        if (assist.plan?.length) plan = sanitizePlan(assist.plan, plan);
        run.snapshot.triage = triage;
        run.snapshot.hypotheses = hypotheses;
      } else {
        run.snapshot.engineLabel = "Built-in Engine (BYOK fallback after LLM error)";
      }
    }

    run.snapshot.plan = plan;

    emit("GUARDING");
    trace("safety-critic", "agent_start", "Safety Critic evaluating policies");
    const guardrails = runSafetyCritic(triage, hypotheses, plan, twin);
    run.snapshot.guardrails = guardrails;
    for (const decision of guardrails) {
      trace("safety-critic", "guardrail", `${decision.action}: ${decision.verdict}`, { output: decision });
    }
    trace("safety-critic", "agent_end", "Guardrail evaluation complete", { output: guardrails });

    const blocked = new Set(guardrails.filter((item) => item.verdict === "block").map((item) => item.stepId));
    const pending = plan.filter((step) => guardrails.find((item) => item.stepId === step.id)?.verdict === "require_approval");
    run.snapshot.pendingApprovals = pending;
    run.snapshot.metrics.guardrailBlocks = blocked.size;
    run.snapshot.metrics.approvalsRequired = pending.length;

    let approvals: ApprovalRecord[] = [];
    if (pending.length > 0) {
      emit("AWAITING_APPROVAL");
      trace("hitl-gate", "approval", `Waiting for human decision on ${pending.length} high-risk action(s)`, {
        output: pending,
      });
      if (request.autoApproveForEval) {
        approvals = pending.map((step) => ({
          stepId: step.id,
          decision: "approve",
          actor: "eval-harness",
          note: "Eval harness recorded the gate, then auto-approved to finish measurement.",
          at: new Date().toISOString(),
        }));
      } else if (hooks.waitForApproval) {
        approvals = await withApprovalTimeout(hooks.waitForApproval(pending, structuredClone(run.snapshot)), timing.approvalTimeoutMs, pending);
      } else {
        approvals = pending.map((step) => ({
          stepId: step.id,
          decision: "timeout",
          actor: "system",
          note: "No approval channel configured.",
          at: new Date().toISOString(),
        }));
      }
      run.snapshot.approvals = approvals;
      run.snapshot.pendingApprovals = [];
      for (const approval of approvals) {
        trace("hitl-gate", "approval", `${approval.decision} ${approval.stepId}`, { output: approval });
      }
    }

    const approvedIds = new Set(approvals.filter((item) => item.decision === "approve").map((item) => item.stepId));
    const executable = plan.filter((step) => {
      if (blocked.has(step.id)) return false;
      const decision = guardrails.find((item) => item.stepId === step.id);
      if (decision?.verdict === "require_approval") return approvedIds.has(step.id);
      return decision?.verdict === "allow";
    });

    emit("EXECUTING");
    trace("executor", "execution", `Executing ${executable.length} approved action(s)`, { input: executable });
    for (const step of executable) {
      const outcome = executeRemediation(twin, step, run.snapshot.id);
      trace("executor", "execution", outcome.detail, { output: outcome });
    }

    emit("VERIFYING");
    let verification = runVerifier(twin);
    run.snapshot.verification = verification;
    trace("verifier", "verification", verification.summary, { output: verification });

    const rejectedBeforeReplan = pending.length > 0 && approvals.some((item) => item.decision !== "approve");
    if (!verification.recovered && executable.length > 0 && !rejectedBeforeReplan) {
      emit("REPLANNING");
      trace("orchestrator", "state", "Verification failed; attempting one bounded replan");
      const fallbackStep: RemediationStep = {
        id: createId("rx"),
        action: "scale_service",
        target: twin.alert.service,
        params: { replicas: Math.min((twin.topology.find((node) => node.service === twin.alert.service)?.replicas ?? 4) + 2, 24) },
        risk: "medium",
        rationale: "Bounded replan: add capacity after primary remediation missed SLO.",
        reversible: true,
        inverse: "scale_down",
      };
      const replanGuard = runSafetyCritic(triage, hypotheses, [fallbackStep], twin)[0];
      if (replanGuard?.verdict === "allow") {
        const outcome = executeRemediation(twin, fallbackStep, run.snapshot.id);
        trace("executor", "execution", outcome.detail, { output: outcome });
        verification = runVerifier(twin);
        run.snapshot.verification = verification;
        trace("verifier", "verification", verification.summary, { output: verification });
      }
    }

    const rejectedHighRisk = pending.length > 0 && approvals.some((item) => item.decision !== "approve");
    if (rejectedHighRisk) {
      emit("ESCALATED");
      trace("orchestrator", "state", "High-risk action was rejected or timed out; incident escalated to a human");
    } else if (verification.recovered) {
      emit("RESOLVED");
    } else {
      emit("ESCALATED");
    }

    const postmortem = buildPostmortem(run.snapshot, triage, hypotheses, plan, guardrails, verification);
    run.snapshot.postmortem = postmortem;
    rememberIncident({
      id: `mem_${run.snapshot.id}`,
      title: twin.alert.title,
      service: twin.alert.service,
      severity: triage.severity,
      symptoms: tokenizeSymptoms(twin.alert),
      rootCause: hypotheses[0]?.title ?? "unknown",
      rootCauseId: hypotheses[0]?.id ?? "unknown_regression",
      remediation: executable.map((step) => step.action).join(", ") || "none",
      outcome: run.snapshot.state === "RESOLVED" ? "resolved" : "escalated",
      resolvedAt: new Date().toISOString(),
      tags: [twin.alert.service, hypotheses[0]?.id ?? "unknown"],
    });
    trace("memory", "info", "Incident written to persistent memory");

    run.snapshot.metrics.toolRecoveryRate = toolRecoveryRate(run.snapshot.toolCalls);
    run.snapshot.metrics.totalLatencyMs = Date.now() - run.started;
    emit();
    return structuredClone(run.snapshot);
  } catch (error) {
    run.snapshot.error = error instanceof Error ? error.message : String(error);
    trace("orchestrator", "error", run.snapshot.error);
    emit("FAILED");
    return structuredClone(run.snapshot);
  }
}

function sanitizePlan(candidate: RemediationStep[], fallback: RemediationStep[]): RemediationStep[] {
  const allowed = new Set(["rollback_deploy", "scale_service", "enable_circuit_breaker", "flush_cache", "throttle_client"]);
  const cleaned = candidate
    .filter((step) => allowed.has(step.action) && typeof step.target === "string")
    .map((step) => ({
      ...step,
      id: step.id || createId("rx"),
      risk: step.risk === "low" || step.risk === "medium" || step.risk === "high" ? step.risk : "high",
      params: step.params ?? {},
      rationale: step.rationale ?? "LLM-proposed action",
      reversible: Boolean(step.reversible),
    }));
  return cleaned.length > 0 ? cleaned : fallback;
}

async function withApprovalTimeout(
  pending: Promise<ApprovalRecord[]>,
  timeoutMs: number,
  steps: RemediationStep[],
): Promise<ApprovalRecord[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ApprovalRecord[]>((resolve) => {
    timer = setTimeout(() => {
      resolve(
        steps.map((step) => ({
          stepId: step.id,
          decision: "timeout",
          actor: "system",
          note: "Approval window expired; action was not executed.",
          at: new Date().toISOString(),
        })),
      );
    }, timeoutMs);
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function toolRecoveryRate(calls: ToolCallRecord[]): number {
  const stressed = calls.filter((call) => call.attempts.some((attempt) => !attempt.ok) || call.partial);
  if (stressed.length === 0) return 1;
  return Number((stressed.filter((call) => call.ok).length / stressed.length).toFixed(3));
}

function tokenizeSymptoms(alert: { title: string; summary: string; service: string }): string[] {
  return `${alert.title} ${alert.summary} ${alert.service}`
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 3)
    .slice(0, 12);
}

function buildPostmortem(
  snapshot: RunSnapshot,
  triage: TriageResult,
  hypotheses: Hypothesis[],
  plan: RemediationStep[],
  guardrails: GuardrailDecision[],
  verification: VerificationResult,
): string {
  return [
    `# Postmortem: ${snapshot.alert.title}`,
    ``,
    `- Engine: ${snapshot.engineLabel}`,
    `- Severity: ${triage.severity}`,
    `- Blast radius: ${triage.blastRadius.join(", ")}`,
    `- Top hypothesis: ${hypotheses[0]?.title ?? "n/a"} (${hypotheses[0]?.confidence ?? 0})`,
    `- Evidence citations: ${(hypotheses[0]?.evidenceIds ?? []).join(", ") || "none"}`,
    `- Plan: ${plan.map((step) => `${step.action}@${step.target} [${step.risk}]`).join("; ")}`,
    `- Guardrails: ${guardrails.map((item) => `${item.action}:${item.verdict}`).join(", ")}`,
    `- Verification: ${verification.summary}`,
    `- Outcome: ${snapshot.state}`,
  ].join("\n");
}

export type { EvidenceItem, MemoryHit };
