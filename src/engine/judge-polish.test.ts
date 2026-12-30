import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runOrchestrator } from "@/agents/orchestrator";
import { DEFAULT_CHAOS, FAST_TIMING } from "@/lib/types";
import { buildBuiltinTwin } from "@/sim/generate";

describe("judge-facing polish", () => {
  it("keeps unchanged schema diff lines and labels the forward fix", async () => {
    const snap = await runOrchestrator({
      scenarioId: "schema-incompatible-rollback",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
    });
    const unified = snap.diffPreview?.unified ?? "";
    assert.match(unified, /^ image: orders-writer:/m);
    assert.equal(unified.includes("-image: orders-writer:"), false);
    assert.equal(snap.diffPreview?.commandLabel, "Proposed forward fix");
    assert.equal(snap.diffPreview?.blockedAction, "rollback_deploy");
    assert.match(snap.diffPreview?.rollbackCommand ?? "", /^kubectl set env deploy\/orders-writer /);
    assert.equal(JSON.stringify(snap).includes("kubectl rollout undo"), false);
    assert.match(snap.alert.summary, /destructive schema migration/);
  });

  it("formats pool-expansion saturation to four decimals", async () => {
    const snap = await runOrchestrator({
      scenarioId: "pool-expansion-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
      autoApproveForEval: true,
    });
    assert.match(snap.hazardReview?.predictedImpact ?? "", /Counterfactual DB saturation \d+\.\d{4} /);
  });

  it("uses a schema-specific alert summary", () => {
    const built = buildBuiltinTwin("schema-incompatible-rollback");
    assert.equal(built.alert.title, "Schema-Incompatible Rollback");
    assert.match(built.alert.summary, /destructive schema migration/);
    assert.equal(built.alert.summary.includes("5xx spike after canary deploy"), false);
  });
});
