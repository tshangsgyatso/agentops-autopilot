import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runOrchestrator } from "@/agents/orchestrator";
import { DEFAULT_CHAOS, DEFAULT_TIMING } from "@/lib/types";

describe("round 5 circuit trace metadata", () => {
  it("sets meta.before to the pre-transition state on every circuit event", async () => {
    const recovered = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: { ...DEFAULT_CHAOS, injectRateLimit: true },
      engine: "builtin",
      timing: DEFAULT_TIMING,
      autoApproveForEval: true,
    });
    const circuitEvents = recovered.trace.filter((event) => event.kind === "circuit");
    assert.ok(circuitEvents.length > 0, "expected circuit events on a retryable 429 run");
    assert.ok(circuitEvents.some((event) => event.title.includes("OPEN -> HALF_OPEN")));
    for (const event of circuitEvents) {
      assert.equal(event.meta?.before, event.meta?.from, `${event.title} before=${String(event.meta?.before)} from=${String(event.meta?.from)}`);
    }
  });
});
