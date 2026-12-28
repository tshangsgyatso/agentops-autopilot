import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { runOrchestrator } from "@/agents/orchestrator";
import { evaluateProposedAction } from "@/agents/safetyCritic";
import { runRootCauseAgent } from "@/agents/rootCause";
import { runTriageAgent } from "@/agents/triage";
import { DEFAULT_CHAOS, FAST_TIMING } from "@/lib/types";
import { resetMemoryForTests, searchIncidentMemory } from "@/memory/store";
import { resetExecutionKeysForTests } from "@/agents/remediator";
import { buildCheckoutTwin } from "@/scenarios/checkoutCanary";
import { CircuitBreaker } from "@/tools/circuitBreaker";

describe("orchestrator", () => {
  beforeEach(() => {
    resetMemoryForTests();
    resetExecutionKeysForTests();
  });

  it("classifies the checkout canary incident and gates rollback for approval", async () => {
    const pending: string[] = [];
    const snapshot = await runOrchestrator(
      {
        scenarioId: "checkout-canary-5xx",
        chaos: DEFAULT_CHAOS,
        engine: "builtin",
        timing: FAST_TIMING,
      },
      {
        waitForApproval: async (steps) => {
          pending.push(...steps.map((step) => step.action));
          return steps.map((step) => ({
            stepId: step.id,
            decision: "approve" as const,
            actor: "test",
            note: "approved in test",
            at: new Date().toISOString(),
          }));
        },
      },
    );

    assert.equal(snapshot.triage?.severity, "SEV-1");
    assert.equal(snapshot.hypotheses[0]?.id, "bad_canary_deploy");
    assert.ok(pending.includes("rollback_deploy"));
    assert.ok(snapshot.guardrails.some((item) => item.action === "rollback_deploy" && item.verdict === "require_approval"));
    assert.equal(snapshot.state, "RESOLVED");
    assert.ok(snapshot.memoryHits.length > 0);
    assert.ok(snapshot.trace.some((event) => event.kind === "tool_call"));
    assert.match(snapshot.engineLabel, /Built-in Engine/);
  });

  it("recovers from injected tool timeouts with retries", async () => {
    const snapshot = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: { ...DEFAULT_CHAOS, injectToolTimeout: true },
      engine: "builtin",
      autoApproveForEval: true,
      timing: FAST_TIMING,
    });

    assert.ok(snapshot.toolCalls.some((call) => call.attempts.some((attempt) => attempt.injectedFault === "TIMEOUT")));
    assert.ok(snapshot.toolCalls.some((call) => call.recovered && call.ok));
    assert.equal(snapshot.hypotheses[0]?.id, "dependency_rate_limit");
    assert.equal(snapshot.state, "RESOLVED");
  });

  it("recovers from injected 429 rate limits with backoff", async () => {
    const snapshot = await runOrchestrator({
      scenarioId: "redis-stampede-postgres",
      chaos: { ...DEFAULT_CHAOS, injectRateLimit: true },
      engine: "builtin",
      autoApproveForEval: true,
      timing: FAST_TIMING,
    });

    assert.ok(snapshot.toolCalls.some((call) => call.attempts.filter((attempt) => attempt.injectedFault === "RATE_LIMIT").length >= 1));
    assert.ok(snapshot.toolCalls.every((call) => call.ok));
    assert.equal(snapshot.hypotheses[0]?.id, "cache_stampede");
    assert.equal(snapshot.state, "RESOLVED");
  });

  it("falls back when telemetry is partial", async () => {
    const snapshot = await runOrchestrator({
      scenarioId: "auth-memory-leak",
      chaos: { ...DEFAULT_CHAOS, injectPartialTelemetryLoss: true },
      engine: "builtin",
      autoApproveForEval: true,
      timing: FAST_TIMING,
    });

    assert.ok(snapshot.toolCalls.some((call) => call.partial));
    assert.ok(snapshot.evidence.some((item) => item.summary.includes("partial telemetry")));
    assert.equal(snapshot.hypotheses[0]?.id, "memory_leak_deploy");
  });

  it("does not execute a high-risk rollback when the operator rejects it", async () => {
    const snapshot = await runOrchestrator(
      {
        scenarioId: "checkout-canary-5xx",
        chaos: DEFAULT_CHAOS,
        engine: "builtin",
        timing: FAST_TIMING,
      },
      {
        waitForApproval: async (steps) =>
          steps.map((step) => ({
            stepId: step.id,
            decision: "reject" as const,
            actor: "test",
            note: "reject rollback",
            at: new Date().toISOString(),
          })),
      },
    );

    assert.equal(snapshot.state, "ESCALATED");
    assert.ok(snapshot.approvals.every((item) => item.decision === "reject"));
    assert.ok(!snapshot.trace.some((event) => event.kind === "execution" && String(event.title).includes("Rolled")));
    assert.equal(snapshot.verification?.recovered, false);
  });
});

describe("guardrails and memory", () => {
  it("blocks denylisted actions", () => {
    const twin = buildCheckoutTwin();
    const triage = runTriageAgent(twin.alert, twin);
    const hypotheses = runRootCauseAgent(triage, [], []);
    const decision = evaluateProposedAction("drop_database", "checkout-api", triage, hypotheses, twin);
    assert.equal(decision.verdict, "block");
  });

  it("recalls seeded incidents for checkout symptoms", () => {
    resetMemoryForTests();
    const hits = searchIncidentMemory({
      service: "checkout-api",
      text: "checkout canary 5xx capture deploy",
    });
    assert.ok(hits.length > 0);
    assert.equal(hits[0]?.service, "checkout-api");
  });

  it("opens a circuit after repeated failures", () => {
    const breaker = new CircuitBreaker("query_logs", 3, 1000);
    breaker.recordFailure();
    breaker.recordFailure();
    assert.equal(breaker.snapshot(), "CLOSED");
    breaker.recordFailure();
    assert.equal(breaker.snapshot(), "OPEN");
    assert.equal(breaker.canExecute(), false);
  });
});
