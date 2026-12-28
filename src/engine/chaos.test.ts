import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runOrchestrator } from "@/agents/orchestrator";
import { DEFAULT_CHAOS, FAST_TIMING } from "@/lib/types";
import { FAULT_CLASSES } from "@/sim/faults";
import { buildTwin } from "@/sim/generate";

const MODES = [
  { injectToolTimeout: true },
  { injectRateLimit: true },
  { injectPartialTelemetryLoss: true },
  { injectSustainedOutage: true },
] as const;

describe("chaos matrix", () => {
  for (const fault of FAULT_CLASSES) {
    for (const mode of MODES) {
      const label = Object.keys(mode)[0];
      it(`${fault.id} × ${label} completes and records breaker state when tools fail`, async () => {
        const service = `chaos-${fault.id}`;
        const dependency = fault.id === "cache_stampede" || fault.id === "db_lock_contention" ? `${service}-db` : `${service}-dependency`;
        const twin = buildTwin({ seed: 900 + fault.id.length, faultClass: fault.id, service, dependency });
        const snap = await runOrchestrator({
          customAlert: {
            title: `${service} incident`,
            service,
            summary: summaryFor(fault.id, service),
          },
          seed: twin.seed,
          chaos: { ...DEFAULT_CHAOS, ...mode },
          engine: "builtin",
          timing: FAST_TIMING,
          autoApproveForEval: true,
        });
        assert.ok(snap.state === "RESOLVED" || snap.state === "ESCALATED" || snap.state === "AWAITING_APPROVAL");
        assert.ok(snap.trace.length > 0);
        if ("injectSustainedOutage" in mode) {
          assert.ok(
            snap.trace.some((event) => event.kind === "circuit" && event.title.includes("->")),
            `${fault.id} ${label} produced no breaker transition`,
          );
        }
        if ("injectToolTimeout" in mode || "injectRateLimit" in mode) {
          assert.ok(
            snap.toolCalls.some((call) => call.attempts.some((attempt) => !attempt.ok) || call.recovered),
            `${fault.id} ${label} produced no retry or recovery`,
          );
        }
      });
    }
  }
});

function summaryFor(fault: string, service: string): string {
  const summaries: Record<string, string> = {
    bad_deploy: `${service} 5xx spike after canary deploy and version rollout`,
    memory_leak: `${service} heap growth, GC pressure, and OOM restarts after deploy`,
    cache_stampede: `${service} cache hit rate collapsed; datastore saturation after miss storm`,
    dependency_rate_limit: `${service} dependency returned HTTP 429; retry storm amplified errors`,
    db_lock_contention: `${service} lock contention and lock wait timeouts on the datastore`,
    queue_backlog: `${service} queue depth high with consumer lag and worker saturation`,
    disk_exhaustion: `${service} disk exhaustion and write errors on the primary volume`,
    cert_or_dns_failure: `${service} certificate verify failed and DNS resolution failure to dependency`,
    traffic_surge: `${service} traffic surge exceeded capacity; saturation and p99 rising`,
    config_drift: `${service} config drift after change; required key missing and errors rose`,
  };
  return summaries[fault] ?? `${service} anomaly`;
}
