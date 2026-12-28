import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runOrchestrator } from "@/agents/orchestrator";
import { parseIngestPayload } from "@/ingest/parse";
import { NGINX_502_SAMPLE } from "@/ingest/samples";
import { DEFAULT_CHAOS, FAST_TIMING } from "@/lib/types";
import { classifyCustomAlert } from "@/sim/generate";
import { POST as startRun } from "@/app/api/runs/route";
import {
  INCIDENT_RUN_LIMIT,
  rateLimitBody,
  resetRateLimitForTests,
  takeToken,
} from "@/runtime/rateLimit";

const NGINX_TIMEOUT_LOG = "upstream timed out (110: Connection timed out) while reading response header from upstream";

describe("round 3 demo reliability", () => {
  it("allows 20 sequential incident-run tokens and rejects a genuine flood", async () => {
    resetRateLimitForTests();
    for (let i = 0; i < 20; i += 1) {
      const token = takeToken("runs:judge", INCIDENT_RUN_LIMIT, 10 * 60_000);
      assert.equal(token.ok, true, `demo run ${i + 1} was limited`);
    }
    for (let i = 20; i < INCIDENT_RUN_LIMIT; i += 1) {
      assert.equal(takeToken("runs:judge", INCIDENT_RUN_LIMIT, 10 * 60_000).ok, true);
    }
    const blocked = takeToken("runs:judge", INCIDENT_RUN_LIMIT, 10 * 60_000);
    assert.equal(blocked.ok, false);
    assert.match(rateLimitBody("incident runs", blocked.retryAfterMs).error, /Retry after \d+ seconds/);

    resetRateLimitForTests();
    for (let i = 0; i < INCIDENT_RUN_LIMIT; i += 1) {
      assert.equal(takeToken("runs:judge-http", INCIDENT_RUN_LIMIT, 10 * 60_000).ok, true);
    }
    const flooded = await startRun(new Request("http://local/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "judge-http" },
      body: JSON.stringify({ scenarioId: "payment-429-cascade" }),
    }));
    assert.equal(flooded.status, 429);
    const floodedBody = await flooded.json() as { error?: string; retryAfterMs?: number };
    assert.match(floodedBody.error ?? "", /Rate limit exceeded for incident runs\. Retry after \d+ seconds/);
    assert.equal(typeof floodedBody.retryAfterMs, "number");
    assert.match(flooded.headers.get("Retry-After") ?? "", /^\d+$/);
  });

  it("stamps real request times and unique run ids", async () => {
    const before = Date.now();
    const first = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
    });
    const second = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
    });
    assert.notEqual(first.id, second.id);
    assert.notEqual(first.createdAt, "1970-01-01T00:00:00.000Z");
    assert.ok(Date.parse(first.createdAt) >= before - 1000);
    assert.ok(Date.parse(first.updatedAt) >= Date.parse(first.createdAt));
  });

  it("does not classify an nginx upstream timeout as a 429 cascade", async () => {
    const classified = classifyCustomAlert({
      title: "Nginx upstream failure on edge-proxy",
      service: "edge-proxy",
      summary: NGINX_TIMEOUT_LOG,
    });
    assert.equal(classified.faultClass, "unknown");
    assert.ok(classified.confidence < 0.55);
    const ingested = parseIngestPayload(NGINX_TIMEOUT_LOG);
    const snap = await runOrchestrator({
      customAlert: ingested.alert,
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
      ingestSource: ingested.source,
    });
    assert.notEqual(snap.hypotheses[0]?.id, "dependency_rate_limit");
    assert.equal(snap.hypotheses.some((item) => item.id === "dependency_rate_limit" && item.confidence >= 0.9), false);
    assert.equal(snap.state, "ESCALATED");
    assert.ok(snap.escalationBundle);
    assert.match(snap.escalationBundle?.reason ?? "", /sufficient confidence|insufficient|ambiguous/i);
    const sample = parseIngestPayload(NGINX_502_SAMPLE);
    assert.match(sample.alert.summary, /upstream timed out/);
  });

  it("keeps predicted recovery equal to the counterfactual error drop", async () => {
    const snap = await runOrchestrator({
      scenarioId: "auth-memory-leak",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
    });
    const rollback = snap.counterfactuals.find((item) => item.action === "rollback_deploy" && item.hypothesisId === "memory_leak");
    assert.ok(rollback);
    assert.equal(rollback!.predictedRecovery, Number((rollback!.beforeError - rollback!.afterError).toFixed(4)));
    assert.equal(snap.plan[0]?.predictedRecovery, rollback!.predictedRecovery);
    assert.match(snap.diffPreview?.rollbackCommand ?? "", /^kubectl rollout undo deploy\/auth-service$/);
  });

  it("counts blocked hazard verdicts in metrics.guardrailBlocks", async () => {
    for (const scenarioId of ["pool-expansion-cascade", "schema-incompatible-rollback", "retry-storm-amplification"]) {
      const snap = await runOrchestrator({
        scenarioId,
        chaos: DEFAULT_CHAOS,
        engine: "builtin",
        timing: FAST_TIMING,
        autoApproveForEval: true,
      });
      const blocked = snap.guardrails.filter((item) => item.verdict === "block").length;
      assert.ok(blocked >= 1, `${scenarioId} recorded no blocked verdict`);
      assert.equal(snap.metrics.guardrailBlocks, blocked);
    }
  });

  it("recovers a retryable 429 path back to CLOSED and keeps a sustained outage OPEN", async () => {
    const recovered = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: { ...DEFAULT_CHAOS, injectRateLimit: true },
      engine: "builtin",
      timing: FAST_TIMING,
      autoApproveForEval: true,
    });
    const titles = recovered.trace.filter((event) => event.kind === "circuit").map((event) => event.title);
    assert.ok(titles.some((title) => title.includes("CLOSED -> OPEN")), titles.join(" | "));
    assert.ok(titles.some((title) => title.includes("OPEN -> HALF_OPEN")), titles.join(" | "));
    assert.ok(titles.some((title) => title.includes("HALF_OPEN -> CLOSED")), titles.join(" | "));
    assert.ok(recovered.breakers.some((item) => item.state === "CLOSED"));
    assert.equal(recovered.breakers.some((item) => item.state === "OPEN"), false);

    const sustained = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: { ...DEFAULT_CHAOS, injectSustainedOutage: true },
      engine: "builtin",
      timing: FAST_TIMING,
      autoApproveForEval: true,
    });
    const metricsBreaker = sustained.breakers.find((item) => item.tool === "query_metrics");
    assert.equal(metricsBreaker?.state, "OPEN");
    assert.equal(sustained.state, "ESCALATED");
    assert.equal(sustained.trace.some((event) => event.title.includes("HALF_OPEN -> CLOSED") && event.title.includes("query_metrics")), false);
  });
});
