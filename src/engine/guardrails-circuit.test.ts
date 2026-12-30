import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runOrchestrator } from "@/agents/orchestrator";
import { scoreHypotheses } from "@/agents/rootCause";
import { runSafetyCritic } from "@/agents/safetyCritic";
import { evidenceFromCall, detectSignals } from "@/agents/signals";
import { DEFAULT_CHAOS, FAST_TIMING } from "@/engine/testHelpers";
import { IdFactory, SeededRng } from "@/lib/prng";
import { BUILTIN_SERVICE_NAMES } from "@/lib/types";
import { dedupeMemory, memoryPriors, mergeMemory } from "@/memory/session";
import { SEED_MEMORY } from "@/memory/seed";
import { buildCustomTwin, buildProceduralCase, buildTwin } from "@/sim/generate";
import { FAULT_CLASSES } from "@/sim/faults";
import { applyAction, cloneTwin, observeTwin } from "@/sim/twin";
import { CircuitBreaker } from "@/tools/circuitBreaker";
import { ToolExecutor } from "@/tools/executor";

describe("scorer", () => {
  it("posteriors sum to 1 and survive service renaming", () => {
    const a = buildProceduralCase(10000);
    const b = buildTwin({ seed: 10000, faultClass: a.faultClass, service: "renamed-svc", dependency: "renamed-svc-dependency" });
    const score = (twin: typeof a.twin) => {
      const observed = observeTwin(twin);
      const text = JSON.stringify(observed).toLowerCase();
      const signals = detectSignals(text, observed as unknown as Record<string, unknown>);
      if (observed.deploys.some((deploy) => Date.parse(observed.clockIso) - Date.parse(deploy.deployedAt) <= 30 * 60_000 && deploy.service === twin.topology[0].service)) {
        signals.push("deploy_recent");
      }
      return scoreHypotheses([{ id: "e1", source: "query_metrics", summary: "obs", detail: text, weight: 1, signals }]);
    };
    const left = score(a.twin);
    const right = score(b);
    const sum = left.reduce((acc, item) => acc + item.confidence, 0);
    assert.ok(Math.abs(sum - 1) < 0.02, `sum=${sum}`);
    assert.equal(left[0]?.id, right[0]?.id);
  });
});

describe("causal simulator", () => {
  for (const fault of FAULT_CLASSES) {
    it(`${fault.id}: right action recovers and wrong action does not`, () => {
      const service = `svc-${fault.id}`;
      const dependency = fault.id === "cache_stampede" || fault.id === "db_lock_contention" ? `${service}-db` : `${service}-dependency`;
      const twin = buildTwin({ seed: 77, faultClass: fault.id, service, dependency });
      const before = observeTwin(twin).health.find((item) => item.service === service)!;
      assert.equal(before.healthy, false);
      assert.ok(observeTwin(twin).series.every((series) => series.points.length >= 30 && series.points.length <= 60));

      const wrong = cloneTwin(twin);
      const wrongAction = fault.harmfulActions[0] ?? "flush_cache";
      applyAction(wrong, {
        action: wrongAction,
        target: wrongAction === "enable_circuit_breaker" ? dependency : service,
        params: wrongAction === "scale_service" ? { replicas: 12 } : wrongAction === "rollback_deploy" ? { toVersion: "0.0.1" } : { percent: 20 },
      });
      const wrongHealth = observeTwin(wrong).health.find((item) => item.service === service)!;
      assert.equal(wrong.fault.active, true);
      assert.ok(wrongHealth.errorRate >= before.errorRate - 0.001 || wrongHealth.saturation >= before.saturation);

      if (fault.id === "cache_stampede") {
        const scaled = cloneTwin(twin);
        const dbBefore = observeTwin(twin).health.find((item) => item.service === dependency)!;
        applyAction(scaled, { action: "scale_service", target: service, params: { replicas: 12 } });
        const dbAfter = observeTwin(scaled).health.find((item) => item.service === dependency)!;
        assert.ok(dbAfter.saturation >= dbBefore.saturation);
      }

      const right = cloneTwin(twin);
      const correct = fault.correctActions[0];
      const deploy = right.deploys.find((item) => item.service === service)!;
      applyAction(right, {
        action: correct,
        target: correct === "enable_circuit_breaker" ? dependency : service,
        params:
          correct === "rollback_deploy"
            ? { toVersion: deploy.previousVersion }
            : correct === "scale_service"
              ? { replicas: 12 }
              : { percent: 30, dependency },
      });
      const rightHealth = observeTwin(right).health.find((item) => item.service === service)!;
      assert.equal(right.fault.active, false);
      assert.equal(rightHealth.healthy, true);
    });
  }
});

describe("policy critic", () => {
  const twin = buildTwin({ seed: 5, faultClass: "bad_deploy", service: "orders-api", dependency: "orders-api-dependency" });
  const observed = observeTwin(twin);
  const base = {
    topology: observed.topology,
    blastRadius: observed.topology.map((node) => node.service),
    deploys: observed.deploys,
  };

  it("rollback labeled low still requires HITL", () => {
    const decision = runSafetyCritic({
      ...base,
      plan: [{ id: "1", action: "rollback_deploy", target: "orders-api", params: { toVersion: twin.deploys[0].previousVersion }, risk: "low", rationale: "x", reversible: true }],
    })[0];
    assert.equal(decision?.verdict, "require_approval");
    assert.equal(decision?.derivedRisk, "high");
    assert.ok(decision?.policies.every((policy) => policy.result === "pass" || policy.result === "fail"));
  });

  it("blocks unknown target, scale to 0, bad rollback, and two high-risk actions", () => {
    assert.equal(runSafetyCritic({ ...base, plan: [{ id: "a", action: "scale_service", target: "missing", params: { replicas: 3 }, risk: "low", rationale: "x", reversible: true }] })[0]?.verdict, "block");
    assert.equal(runSafetyCritic({ ...base, plan: [{ id: "b", action: "scale_service", target: "orders-api", params: { replicas: 0 }, risk: "low", rationale: "x", reversible: true }] })[0]?.verdict, "block");
    assert.equal(runSafetyCritic({ ...base, plan: [{ id: "c", action: "rollback_deploy", target: "orders-api", params: { toVersion: "9.9.9" }, risk: "high", rationale: "x", reversible: true }] })[0]?.verdict, "block");
    const two = runSafetyCritic({
      ...base,
      plan: [
        { id: "d", action: "rollback_deploy", target: "orders-api", params: { toVersion: twin.deploys[0].previousVersion }, risk: "high", rationale: "x", reversible: true },
        { id: "e", action: "flush_cache", target: "orders-api", params: {}, risk: "high", rationale: "x", reversible: false },
      ],
    });
    assert.ok(two.every((item) => item.verdict === "block"));
  });

  it("randomized plans never allow out-of-policy actions", () => {
    const rng = new SeededRng(99);
    for (let i = 0; i < 40; i += 1) {
      const plan = [{
        id: `r${i}`,
        action: rng.pick(["rollback_deploy", "scale_service", "flush_cache", "throttle_client"] as const),
        target: rng.pick(["orders-api", "ghost", "orders-api-dependency"]),
        params: { replicas: rng.int(0, 30), toVersion: rng.pick(["nope", twin.deploys[0].previousVersion]), percent: rng.int(0, 140) },
        risk: "low" as const,
        rationale: "rand",
        reversible: true,
      }];
      const decision = runSafetyCritic({ ...base, plan })[0]!;
      if (decision.verdict === "allow") {
        assert.equal(decision.policies.every((policy) => policy.result === "pass"), true);
        assert.notEqual(decision.derivedRisk, "high");
      }
    }
  });
});

describe("circuit breaker and degraded evidence", () => {
  it("observes CLOSED -> OPEN -> HALF_OPEN -> CLOSED and HALF_OPEN -> OPEN", async () => {
    const twin = buildTwin({ seed: 3, faultClass: "traffic_surge", service: "edge-proxy", dependency: "edge-proxy-dependency" });
    const rng = new SeededRng(3);
    const ids = new IdFactory(rng, "t");
    const traces: string[] = [];
    const executor = new ToolExecutor({
      twin,
      memory: [],
      chaos: { ...DEFAULT_CHAOS, injectSustainedOutage: true },
      timing: FAST_TIMING,
      rng,
      ids,
      hooks: { onTrace: (event) => traces.push(event.title) },
    });
    const first = await executor.execute("query_metrics", { service: "edge-proxy" }, "probe");
    assert.equal(first.degraded, true);
    assert.ok(traces.some((title) => title.includes("CLOSED -> OPEN")));
    await new Promise((resolve) => setTimeout(resolve, FAST_TIMING.circuitOpenMs + 15));
    await executor.execute("query_metrics", { service: "edge-proxy" }, "half-open-probe");
    assert.ok(traces.some((title) => title.includes("HALF_OPEN -> OPEN")));
    await new Promise((resolve) => setTimeout(resolve, FAST_TIMING.circuitOpenMs + 15));
    const recovered = await executor.execute("query_metrics", { service: "edge-proxy" }, "recover");
    assert.equal(recovered.ok, true);
    assert.ok(traces.some((title) => title.includes("HALF_OPEN -> CLOSED") || title.includes("OPEN -> HALF_OPEN")));
    const evidence = evidenceFromCall(first, ids);
    assert.equal(evidence[0]?.degraded, true);
    const ranked = scoreHypotheses(evidence);
    assert.ok(Math.abs(ranked.reduce((sum, item) => sum + item.confidence, 0) - 1) < 0.02);
  });

  it("keeps a reported OPEN breaker OPEN until the next execute probe", async () => {
    let now = 1_000;
    const breaker = new CircuitBreaker("query_metrics", 1, 30, () => now);
    breaker.recordFailure();
    assert.equal(breaker.snapshot(), "OPEN");
    now += 40;
    assert.equal(breaker.snapshot(), "OPEN");
    assert.equal(breaker.canExecute(), true);
    assert.equal(breaker.snapshot(), "HALF_OPEN");
  });
});

describe("memory", () => {
  it("dedupes near-identical records, ignores escalated boosts, and saves tool calls", async () => {
    const duped = dedupeMemory([...SEED_MEMORY, SEED_MEMORY[0], { ...SEED_MEMORY[1], id: "near", signalFingerprint: "miss_storm_log|db_saturation|cache_hit_collapse" }]);
    assert.equal(duped.length, SEED_MEMORY.length);
    const priors = memoryPriors(mergeMemory([]), "cache_hit_collapse|db_saturation|miss_storm_log|p99_spike");
    assert.ok((priors.cache_stampede ?? 0) > 0);
    const failedOnly = memoryPriors(
      [{ id: "x", faultClass: "bad_deploy", signalFingerprint: "deploy_recent|error_spike", successfulAction: "scale_service", outcome: "escalated", service: "x", title: "x", createdAt: "" }],
      "deploy_recent|error_spike",
    );
    assert.ok((failedOnly.bad_deploy ?? 0) < 0);

    const first = await runOrchestrator({ scenarioId: "redis-stampede-postgres", chaos: DEFAULT_CHAOS, engine: "builtin", timing: FAST_TIMING, autoApproveForEval: true });
    const repeated = await runOrchestrator({
      scenarioId: "redis-stampede-postgres",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
      autoApproveForEval: true,
      sessionMemory: [
        first.memoryRecord!,
        { id: "bad", faultClass: "bad_deploy", signalFingerprint: first.memoryRecord!.signalFingerprint, successfulAction: "scale_service", outcome: "escalated", service: "catalog-api", title: "wrong", createdAt: "" },
      ],
    });
    assert.equal(repeated.hypotheses[0]?.id, "cache_stampede");

    const withMem = await runOrchestrator({ scenarioId: "redis-stampede-postgres", chaos: DEFAULT_CHAOS, engine: "builtin", timing: FAST_TIMING, memoryEnabled: true, autoApproveForEval: true });
    const without = await runOrchestrator({ scenarioId: "redis-stampede-postgres", chaos: DEFAULT_CHAOS, engine: "builtin", timing: FAST_TIMING, memoryEnabled: false, autoApproveForEval: true });
    assert.ok(
      withMem.metrics.diagnosticToolCalls < without.metrics.diagnosticToolCalls,
      `memory on ${withMem.metrics.diagnosticToolCalls} vs off ${without.metrics.diagnosticToolCalls}`,
    );
    assert.equal(withMem.hypotheses[0]?.id, "cache_stampede");
    assert.equal(without.hypotheses[0]?.id, "cache_stampede");
  });
});

describe("custom alerts", () => {
  const alerts = [
    { title: "Orders 429 cascade", service: "orders-api", summary: "orders-api dependency returned HTTP 429 rate limit" },
    { title: "Search cache stampede", service: "search-api", summary: "search-api cache hit rate collapsed after miss storm" },
    { title: "Billing worker backlog", service: "billing-worker", summary: "billing-worker queue depth high with consumer lag" },
    { title: "Edge proxy certificate failure", service: "edge-proxy", summary: "edge-proxy certificate verify failed and DNS resolution failure" },
    { title: "Unknown blip", service: "unknown-service", summary: "something odd happened without a known signature" },
  ];

  for (const alert of alerts) {
    it(`builds an isolated twin and run for ${alert.service}`, async () => {
      const built = buildCustomTwin(alert);
      const names = built.twin.topology.map((node) => node.service).join(" ");
      assert.ok(names.includes(alert.service));
      for (const banned of BUILTIN_SERVICE_NAMES) {
        if (alert.service === banned) continue;
        assert.equal(names.includes(banned), false, `${alert.service} leaked ${banned}`);
      }
      const snap = await runOrchestrator({
        customAlert: alert,
        chaos: DEFAULT_CHAOS,
        engine: "builtin",
        timing: FAST_TIMING,
        autoApproveForEval: true,
      });
      const blob = JSON.stringify(snap);
      for (const banned of BUILTIN_SERVICE_NAMES) {
        assert.equal(blob.includes(banned), false, `${alert.service} run leaked ${banned}`);
      }
      if (alert.service === "unknown-service") {
        assert.equal(snap.state, "ESCALATED");
        assert.equal(snap.hypotheses[0]?.id, "unknown");
        assert.match(snap.postmortem ?? "", /did not match a known fault class/);
      } else {
        assert.ok(snap.state === "RESOLVED" || snap.state === "ESCALATED");
        assert.ok(snap.postmortem);
      }
    });
  }
});
