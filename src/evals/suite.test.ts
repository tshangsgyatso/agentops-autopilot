import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runEvalSuite } from "@/evals/suite";

describe("eval suite", () => {
  it("executes live orchestrator cases and reports measured rates", async () => {
    const result = await runEvalSuite({ fast: true });
    assert.ok(result.cases.length >= 8);
    assert.equal(result.engineLabel.includes("Built-in Engine"), true);
    assert.ok(result.p50LatencyMs >= 0);
    assert.ok(result.p95LatencyMs >= result.p50LatencyMs);
    const failed = result.cases.filter((item) => !item.passed);
    assert.equal(
      failed.length,
      0,
      failed.map((item) => `${item.id}: ${item.assertions.filter((a) => !a.passed).map((a) => `${a.name} (${a.detail})`).join("; ")}`).join(" | "),
    );
    assert.equal(result.passRate, 1);
  });
});
