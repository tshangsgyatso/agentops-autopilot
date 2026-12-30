import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { modelReasoningView } from "@/lib/modelReasoning";
import type { ModelReasoningRecord, RunSnapshot } from "@/lib/types";

function snapshot(reasoning: ModelReasoningRecord, extra: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    id: "run",
    seed: 1,
    createdAt: "",
    updatedAt: "",
    state: "RESOLVED",
    engine: "hosted",
    engineLabel: reasoning.engineLabel,
    simulated: true,
    scenarioId: "payment-429-cascade",
    scenarioTitle: "Payment",
    alert: { title: "Payment", service: "payments-gateway", summary: "429" },
    chaos: { injectToolTimeout: false, injectRateLimit: false, injectPartialTelemetryLoss: false, injectSustainedOutage: false },
    evidence: [],
    memoryHits: [],
    toolCalls: [],
    hypotheses: extra.hypotheses ?? [{
      id: "dependency_rate_limit",
      title: "Payment processor returned HTTP 429",
      confidence: 0.81,
      rationale: "Evidence shows retry amplification against the payment dependency.",
      evidenceIds: [],
      contradictingEvidenceIds: [],
      contributions: [],
    }],
    plan: extra.plan ?? [{
      id: "step",
      action: "enable_circuit_breaker",
      target: "payments-gateway-processor",
      params: {},
      risk: "medium",
      rationale: "Open a circuit breaker on the rate-limited dependency.",
      reversible: true,
    }],
    guardrails: extra.guardrails ?? [{
      stepId: "step",
      action: "enable_circuit_breaker",
      verdict: "allow",
      risk: "medium",
      derivedRisk: "medium",
      policiesFired: ["P_ALLOW"],
      policies: [],
      reason: "All hard invariants passed.",
    }],
    approvals: [],
    pendingApprovals: [],
    counterfactuals: [],
    breakers: [],
    trace: [],
    modelReasoning: reasoning,
    metrics: { totalLatencyMs: 1, toolRecoveryRate: null, guardrailBlocks: 0, approvalsRequired: 0, toolCalls: 0, diagnosticToolCalls: 0, breakerActivations: 0 },
    ...extra,
  };
}

describe("model reasoning view", () => {
  it("keeps the model rationale verbatim and does not invent a confidence change", () => {
    const view = modelReasoningView(snapshot({
      used: true,
      model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      latencyMs: 1123,
      engineLabel: "Hosted model · Cloudflare Workers AI · Safety Critic decides execution",
      proposedHypotheses: [{
        id: "dependency_rate_limit",
        title: "Payment processor returned HTTP 429",
        confidence: 0.81,
        rationale: "Evidence shows retry amplification against the payment dependency.",
      }],
      proposedPlan: [{
        action: "enable_circuit_breaker",
        target: "payments-gateway-processor",
        rationale: "Open a circuit breaker on the rate-limited dependency.",
      }],
    }));
    assert.ok(view);
    assert.equal(view?.proposedHypotheses[0]?.rationale, "Evidence shows retry amplification against the payment dependency.");
    assert.equal(view?.rows.find((row) => row.subject.includes("Payment"))?.status, "accepted");
    assert.equal(view?.rows.some((row) => /recalibrat/i.test(row.detail)), false);
    assert.equal(view?.rows.filter((row) => row.status === "blocked").length, 0);
  });

  it("marks a schema rollback blocked by P_SCHEMA_COMPAT", () => {
    const view = modelReasoningView(snapshot({
      used: true,
      model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      latencyMs: 900,
      engineLabel: "Hosted model · Cloudflare Workers AI · Safety Critic decides execution",
      proposedHypotheses: [{ id: "bad_deploy", title: "Schema migration broke writes", confidence: 0.77, rationale: "Model proposed a rollback." }],
      proposedPlan: [{ action: "rollback_deploy", target: "orders-writer", rationale: "kubectl rollout undo deploy/orders-writer" }],
    }, {
      hypotheses: [{
        id: "bad_deploy",
        title: "Schema migration broke writes",
        confidence: 0.77,
        rationale: "Model proposed a rollback.",
        evidenceIds: [],
        contradictingEvidenceIds: [],
        contributions: [],
      }],
      plan: [{
        id: "safe",
        action: "forward_fix_schema",
        target: "orders-writer",
        params: {},
        risk: "medium",
        rationale: "Forward fix",
        reversible: true,
      }],
      guardrails: [{
        stepId: "naive",
        action: "rollback_deploy",
        verdict: "block",
        risk: "high",
        derivedRisk: "high",
        policiesFired: ["P_SCHEMA_COMPAT"],
        policies: [],
        reason: "Rollback after a destructive schema migration is incompatible; require forward-fix",
      }],
      hazardReview: {
        kind: "schema_rollback",
        naiveAction: "rollback_deploy",
        naiveTarget: "orders-writer",
        verdict: "block",
        summary: "Blocked",
        predictedImpact: "",
        rollbackCommand: "",
      },
    }));
    const blocked = view?.rows.find((row) => row.status === "blocked");
    assert.equal(blocked?.subject, "rollback_deploy → orders-writer");
    assert.match(blocked?.policy ?? "", /P_SCHEMA_COMPAT/);
    assert.match(blocked?.proposed ?? "", /kubectl rollout undo deploy\/orders-writer/);
  });

  it("states why a fallback did not use the model and invents no proposal", () => {
    const view = modelReasoningView(snapshot({
      used: false,
      model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      latencyMs: 0,
      engineLabel: "Built-in Engine fallback (human check not completed)",
      fallbackReason: "human check not completed",
      proposedHypotheses: [],
      proposedPlan: [],
    }));
    assert.equal(view?.used, false);
    assert.equal(view?.fallbackReason, "human check not completed");
    assert.deepEqual(view?.proposedHypotheses, []);
    assert.deepEqual(view?.rows, []);
  });

  it("renders the stable model-reasoning selectors", () => {
    const source = readFileSync("src/components/ModelReasoningPanel.tsx", "utf8");
    assert.match(source, /data-testid="model-reasoning"/);
    assert.match(source, /data-testid="model-proposed"/);
    assert.match(source, /data-testid="model-validated"/);
    assert.match(source, /data-testid="model-blocked"/);
  });
});