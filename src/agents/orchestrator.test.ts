import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runOrchestrator, resumeOrchestrator } from "@/agents/orchestrator";
import { openContinuation } from "@/runtime/continuation";
import { DEFAULT_CHAOS, FAST_TIMING } from "@/lib/types";

describe("stateless orchestrator", () => {
  it("streams a resolved payment incident with postmortem and N/A recovery when no faults injected", async () => {
    const events: string[] = [];
    const snapshot = await runOrchestrator(
      { scenarioId: "payment-429-cascade", chaos: DEFAULT_CHAOS, engine: "builtin", timing: FAST_TIMING },
      { onEvent: (event) => events.push(event.event) },
    );
    assert.equal(snapshot.state, "RESOLVED");
    assert.ok(snapshot.postmortem);
    assert.equal(snapshot.metrics.toolRecoveryRate, null);
    assert.equal(events.at(-1), "completed");
    assert.ok(events.indexOf("completed") === events.length - 1);
  });

  it("pauses checkout rollback and resumes from a continuation token", async () => {
    const paused = await runOrchestrator({
      scenarioId: "checkout-canary-5xx",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
    });
    assert.equal(paused.state, "AWAITING_APPROVAL");
    assert.ok(paused.continuation);
    const payload = await openContinuation(paused.continuation!);
    const resumed = await resumeOrchestrator({
      continuation: payload,
      decisions: paused.pendingApprovals.map((step) => ({ stepId: step.id, decision: "approve" })),
      timing: FAST_TIMING,
    });
    assert.equal(resumed.state, "RESOLVED");
    assert.equal(resumed.id, paused.id);
    assert.ok(resumed.postmortem);
  });

  it("rejects a tampered continuation", async () => {
    await assert.rejects(() => openContinuation("not-a-token"), /malformed|incomplete|integrity|signature/);
  });

  it("does not execute sibling mutations after human rejection", async () => {
    const paused = await runOrchestrator({
      scenarioId: "checkout-canary-5xx",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
    });
    const resumed = await resumeOrchestrator({
      continuation: await openContinuation(paused.continuation!),
      decisions: paused.pendingApprovals.map((step) => ({ stepId: step.id, decision: "reject" })),
      timing: FAST_TIMING,
    });
    assert.equal(resumed.state, "ESCALATED");
    assert.equal(resumed.trace.some((event) => event.kind === "execution"), false);
    assert.ok(resumed.trace.some((event) => event.title.includes("read-only fallback")));
    assert.ok(resumed.postmortem);
  });
});
