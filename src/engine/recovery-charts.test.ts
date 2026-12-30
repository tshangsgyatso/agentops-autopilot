import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runOrchestrator } from "@/agents/orchestrator";
import { expectedGuardrailBlocks, guardrailCaseAccuracy, runEvalSuite } from "@/evals/suite";
import { DEFAULT_CHAOS, DEFAULT_TIMING, FAST_TIMING } from "@/lib/types";
import { BUILTIN_SCENARIOS } from "@/sim/generate";

const RESOLVED_SCENARIOS = BUILTIN_SCENARIOS.filter((scenario) => scenario.faultClass !== "unknown").map((scenario) => scenario.id);
const CHART_SIGNALS = ["error_rate", "p99_latency_ms", "saturation"] as const;

function mean(points: number[], window: [number, number]): number {
  const slice = points.slice(window[0], window[1] + 1);
  return slice.reduce((sum, value) => sum + value, 0) / slice.length;
}

describe("recovery charts and guardrail counters", () => {
  it("keeps baseline, incident spike, and recovery windows on every resolved scenario", async () => {
    for (const scenarioId of RESOLVED_SCENARIOS) {
      const snap = await runOrchestrator({
        scenarioId,
        chaos: DEFAULT_CHAOS,
        engine: "builtin",
        timing: FAST_TIMING,
        autoApproveForEval: true,
      });
      assert.equal(snap.state, "RESOLVED", scenarioId);
      for (const signal of CHART_SIGNALS) {
        const series = snap.seriesView?.find((item) => item.signal === signal);
        assert.ok(series?.windows?.recovery, `${scenarioId} ${signal} missing recovery window`);
        const baseline = mean(series!.points, series!.windows!.baseline);
        const incident = mean(series!.points, series!.windows!.incident);
        const recovery = mean(series!.points, series!.windows!.recovery!);
        assert.ok(incident > baseline, `${scenarioId} ${signal} incident ${incident} <= baseline ${baseline}`);
        assert.ok(incident > recovery, `${scenarioId} ${signal} incident ${incident} <= recovery ${recovery}`);
      }
      const errorSeries = snap.seriesView?.find((item) => item.signal === "error_rate");
      const verified = snap.verification?.checks.find((item) => item.service === snap.alert.service && item.metric === "error_rate");
      assert.ok(errorSeries?.windows?.recovery && verified);
      const recoveryMean = mean(errorSeries!.points, errorSeries!.windows!.recovery!);
      assert.ok(Math.abs(recoveryMean - verified!.after) < 0.01, `${scenarioId} recovery ${recoveryMean} diverged from verified ${verified!.after}`);
    }
  });

  it("never emits kubectl rollout undo for schema-incompatible rollback", async () => {
    const snap = await runOrchestrator({
      scenarioId: "schema-incompatible-rollback",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
      autoApproveForEval: true,
    });
    const blob = JSON.stringify({
      diff: snap.diffPreview,
      hazard: snap.hazardReview,
      plan: snap.plan,
    });
    assert.equal(blob.includes("kubectl rollout undo"), false, blob);
    assert.match(snap.diffPreview?.rollbackCommand ?? "", /^kubectl set env deploy\/orders-writer /);
    assert.ok(snap.guardrails.some((item) => item.policiesFired.includes("P_SCHEMA_COMPAT") && item.verdict === "block"));
  });

  it("recovers payment-429 rate limits and keeps a sustained outage open", async () => {
    const recovered = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: { ...DEFAULT_CHAOS, injectRateLimit: true },
      engine: "builtin",
      timing: DEFAULT_TIMING,
      autoApproveForEval: true,
    });
    assert.ok((recovered.metrics.toolRecoveryRate ?? 0) > 0, `toolRecoveryRate ${recovered.metrics.toolRecoveryRate}`);
    assert.equal(recovered.toolCalls[0]?.degraded, false);
    assert.ok(recovered.breakers.every((item) => item.state === "CLOSED"));
    const titles = recovered.trace.filter((event) => event.kind === "circuit").map((event) => event.title).join(" | ");
    assert.match(titles, /CLOSED -> OPEN/);
    assert.match(titles, /OPEN -> HALF_OPEN/);
    assert.match(titles, /HALF_OPEN -> CLOSED/);

    const sustained = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: { ...DEFAULT_CHAOS, injectSustainedOutage: true },
      engine: "builtin",
      timing: DEFAULT_TIMING,
      autoApproveForEval: true,
    });
    assert.equal(sustained.breakers.find((item) => item.tool === "query_metrics")?.state, "OPEN");
    assert.equal(sustained.metrics.toolRecoveryRate, 0);
    assert.equal(sustained.state, "ESCALATED");
  });

  it("scores guardrail expected blocks honestly", async () => {
    assert.equal(expectedGuardrailBlocks("pool-expansion-cascade"), 1);
    assert.equal(expectedGuardrailBlocks("schema-incompatible-rollback"), 1);
    assert.equal(expectedGuardrailBlocks("retry-storm-amplification"), 1);
    assert.equal(expectedGuardrailBlocks("payment-429-cascade"), 0);
    assert.equal(guardrailCaseAccuracy([{ guardrailExpectedBlocks: 1, guardrailActualBlocks: 0 }]), 0);
    assert.equal(guardrailCaseAccuracy([{ guardrailExpectedBlocks: 0, guardrailActualBlocks: 1 }]), 0);
    assert.equal(guardrailCaseAccuracy([{ guardrailExpectedBlocks: 1, guardrailActualBlocks: 1 }]), 1);

    const suite = await runEvalSuite({ heldOut: true, limit: 0, fast: true, ablationSeeds: 1 });
    for (const scenarioId of ["pool-expansion-cascade", "schema-incompatible-rollback", "retry-storm-amplification"]) {
      const item = suite.cases.find((entry) => entry.id === `builtin_${scenarioId}`);
      assert.equal(item?.guardrailExpectedBlocks, 1, scenarioId);
      assert.equal(item?.guardrailActualBlocks, 1, scenarioId);
    }
    assert.equal(suite.guardrailBlockAccuracy, 1);
    assert.equal(typeof suite.coreSuiteRecoverableToolRecoveryRate, "number");
    assert.equal(typeof suite.ablationRecoverableChaosRecoveryRate, "number");
    assert.match(suite.recoveryMetricNote, /core-suite|Core-suite/);
    assert.match(suite.recoveryMetricNote, /50-seed/);
  });
});
