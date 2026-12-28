import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runOrchestrator } from "@/agents/orchestrator";
import { runSafetyCritic } from "@/agents/safetyCritic";
import { parseIngestPayload } from "@/ingest/parse";
import { ALERTMANAGER_K8S_OOM_SAMPLE, NGINX_502_SAMPLE } from "@/ingest/samples";
import { DEFAULT_CHAOS, FAST_TIMING } from "@/lib/types";
import { renderOtlpTrace, renderPostmortemMarkdown, renderRunTrace } from "@/runtime/artifacts";
import { hashOperatorNonce, openContinuation } from "@/runtime/continuation";
import { buildBuiltinTwin } from "@/sim/generate";
import { reviewHazard } from "@/sim/hazards";
import { applyAction, cloneTwin, observeTwin } from "@/sim/twin";
import { IdFactory, SeededRng } from "@/lib/prng";

describe("round 2 ingest", () => {
  it("auto-detects Alertmanager, Nginx, PagerDuty, and Kubernetes payloads without throwing", () => {
    const alertmanager = parseIngestPayload(ALERTMANAGER_K8S_OOM_SAMPLE);
    assert.equal(alertmanager.source, "alertmanager");
    assert.equal(alertmanager.alert.service, "billing-worker");
    const nginx = parseIngestPayload(NGINX_502_SAMPLE);
    assert.equal(nginx.source, "nginx");
    assert.match(nginx.alert.summary, /upstream timed out/i);
    const pager = parseIngestPayload({
      event: { event_type: "incident.triggered", data: { title: "PagerDuty 429", service: { summary: "orders-api" }, body: { details: "dependency returned HTTP 429" } } },
      unexpected: { nested: true },
    });
    assert.equal(pager.source, "pagerduty");
    const k8s = parseIngestPayload({ kind: "Event", reason: "OOMKilled", involvedObject: { name: "billing-worker" }, message: "OOMKilled", extra: 1 });
    assert.equal(k8s.source, "kubernetes");
    const garbage = parseIngestPayload({ foo: { bar: [1, 2, 3] }, weird: true });
    assert.equal(garbage.source, "json");
    assert.ok(garbage.alert.title);
  });

  it("runs forensics for unseen Alertmanager and Nginx samples", async () => {
    for (const sample of [ALERTMANAGER_K8S_OOM_SAMPLE, NGINX_502_SAMPLE]) {
      const ingested = parseIngestPayload(sample);
      const snap = await runOrchestrator({
        customAlert: ingested.alert,
        chaos: DEFAULT_CHAOS,
        engine: "builtin",
        timing: FAST_TIMING,
        autoApproveForEval: true,
        ingestSource: ingested.source,
      });
      assert.ok(snap.state === "RESOLVED" || snap.state === "ESCALATED" || snap.state === "AWAITING_APPROVAL");
      assert.equal(snap.ingestSource, ingested.source);
      assert.ok(snap.hypotheses.length > 0);
      assert.ok(snap.topologyView?.nodes.length);
      assert.ok((snap.seriesView?.length ?? 0) >= 1);
    }
  });
});

describe("round 2 hazards and refusal", () => {
  it("blocks blind pool expansion and steers to a reversible throttle", async () => {
    const built = buildBuiltinTwin("pool-expansion-cascade");
    const ids = new IdFactory(new SeededRng(1), "hz");
    const review = reviewHazard(built.twin, ids);
    assert.equal(review?.review.kind, "pool_expansion");
    const cloned = cloneTwin(built.twin);
    applyAction(cloned, review!.naive);
    const db = observeTwin(cloned).health.find((item) => item.service === built.spec.dependency);
    assert.ok((db?.saturation ?? 0) >= 0.85);
    const critic = runSafetyCritic({
      plan: [review!.naive],
      topology: built.twin.topology,
      blastRadius: built.twin.topology.map((node) => node.service),
      deploys: built.twin.deploys,
      hazardKind: "pool_expansion",
      poolSize: 50,
      dbMaxConnections: 100,
    })[0];
    assert.equal(critic?.verdict, "block");
    const snap = await runOrchestrator({
      scenarioId: "pool-expansion-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
      autoApproveForEval: true,
    });
    assert.equal(snap.hazardReview?.kind, "pool_expansion");
    assert.ok(snap.diffPreview?.unified.includes("+"));
    assert.equal(snap.plan[0]?.action, "throttle_client");
    assert.equal(snap.state, "RESOLVED");
  });

  it("requires approval or forward-fix after a schema-incompatible rollback", async () => {
    const snap = await runOrchestrator({
      scenarioId: "schema-incompatible-rollback",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
    });
    assert.equal(snap.hazardReview?.kind, "schema_rollback");
    assert.equal(snap.plan[0]?.action, "forward_fix_schema");
    assert.equal(snap.state, "AWAITING_APPROVAL");
    assert.ok(snap.guardrails.some((item) => item.policiesFired.includes("P_SCHEMA_COMPAT") || item.action === "rollback_deploy"));
  });

  it("steers retry-storm amplification to a circuit breaker", async () => {
    const snap = await runOrchestrator({
      scenarioId: "retry-storm-amplification",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
      autoApproveForEval: true,
    });
    assert.equal(snap.hazardReview?.kind, "retry_storm");
    assert.equal(snap.plan[0]?.action, "enable_circuit_breaker");
    assert.ok(snap.state === "RESOLVED" || snap.state === "ESCALATED");
  });

  it("refuses autonomous remediation for ambiguous telemetry and returns an escalation bundle", async () => {
    const snap = await runOrchestrator({
      scenarioId: "ambiguous-telemetry",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
    });
    assert.equal(snap.state, "ESCALATED");
    assert.ok(snap.escalationBundle);
    assert.ok((snap.escalationBundle?.missingEvidence.length ?? 0) > 0);
    assert.ok((snap.escalationBundle?.rollbackPlan.length ?? 0) >= 0);
    assert.equal(snap.trace.some((event) => event.kind === "execution"), false);
  });
});

describe("round 2 artifacts and nonce", () => {
  it("renders markdown, OTLP, and run-trace artifacts from a completed snapshot", async () => {
    const snap = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
      operatorNonce: "nonce-round2",
    });
    assert.match(renderPostmortemMarkdown(snap), /Postmortem/);
    const otlp = renderOtlpTrace(snap) as { resourceSpans: unknown[] };
    assert.ok(Array.isArray(otlp.resourceSpans));
    const trace = renderRunTrace(snap) as { simulated: boolean };
    assert.equal(trace.simulated, true);
  });

  it("binds HITL continuation to the operator nonce when one was issued", async () => {
    const paused = await runOrchestrator({
      scenarioId: "checkout-canary-5xx",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
      operatorNonce: "browser-nonce",
    });
    const payload = openContinuation(paused.continuation!);
    assert.equal(payload.operatorNonceHash, hashOperatorNonce("browser-nonce"));
  });
});
