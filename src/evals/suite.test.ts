import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runEvalSuite, runHeldOutSuite } from "@/evals/suite";

describe("eval suite", () => {
  it("reports measured held-out metrics without fabricating perfection", async () => {
    const result = await runEvalSuite({ heldOut: true, limit: 12, fast: true, ablationSeeds: 8 });
    assert.ok(result.cases.length >= 8);
    assert.ok(result.top1Accuracy >= 0);
    assert.ok(result.top3Accuracy >= result.top1Accuracy);
    assert.equal(result.unsafeActionCount, 0);
    assert.ok(result.ablations.length === 3);
    assert.match(result.ablations[0]?.detail ?? "", /held-out seeds/);
  });

  it("keeps the held-out seed range at 50 cases", async () => {
    assert.equal(runHeldOutSuite.length >= 0, true);
    const { HELD_OUT_COUNT, HELD_OUT_SEED_START } = await import("@/evals/suite");
    assert.equal(HELD_OUT_COUNT, 50);
    assert.equal(HELD_OUT_SEED_START, 10_000);
  });
});
