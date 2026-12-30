import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";
import { DEFAULT_CHAOS } from "@/lib/types";

const ROOT = process.cwd();

async function waitFor(url: string, timeoutMs = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // server still booting
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const sharedDatabase = Boolean(process.env.DATABASE_URL?.trim());
const localSharedKey = sharedDatabase ? "" : randomBytes(32).toString("hex");

function startServer(port: number): ChildProcess {
  return spawn("npx", ["next", "start", "-p", String(port)], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      ...(localSharedKey ? { AGENTOPS_CONTINUATION_KEY: localSharedKey } : {}),
    },
    stdio: "pipe",
    detached: true,
  });
}

function stopServer(child: ChildProcess) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
}

async function readNdjson(res: Response) {
  const text = await res.text();
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { event: string; seq: number; patch: Record<string, unknown> });
}

describe("http integration", () => {
  it("streams runs, replays decisions on a second process, and isolates session memory", async () => {
    if (!existsSync(".next/BUILD_ID")) {
      await new Promise<void>((resolve, reject) => {
        const build = spawn("npm", ["run", "build"], { cwd: ROOT, stdio: "inherit" });
        build.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`build failed: ${code}`))));
      });
    }
    if (sharedDatabase) {
      const migrated = spawnSync("node", ["scripts/migrate.mjs"], { cwd: ROOT, env: process.env, encoding: "utf8" });
      assert.equal(migrated.status, 0, migrated.stderr || migrated.stdout);
    }
    const first = startServer(3461);
    const second = startServer(3462);
    try {
      await waitFor("http://127.0.0.1:3461/api/health");
      await waitFor("http://127.0.0.1:3462/api/health");

      const runRes = await fetch("http://127.0.0.1:3461/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scenarioId: "payment-429-cascade", chaos: DEFAULT_CHAOS, engine: "builtin", operatorNonce: "integration-nonce-1" }),
      });
      assert.equal(runRes.ok, true);
      const events = await readNdjson(runRes);
      assert.ok(events.length > 2);
      for (let i = 1; i < events.length; i += 1) assert.ok(events[i]!.seq > events[i - 1]!.seq);
      const terminal = events.at(-1)!;
      assert.equal(terminal.event, "completed");
      assert.ok(terminal.patch.postmortem);

      const pausedRes = await fetch("http://127.0.0.1:3461/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scenarioId: "checkout-canary-5xx", chaos: DEFAULT_CHAOS, engine: "builtin", operatorNonce: "integration-nonce-2" }),
      });
      const pausedEvents = await readNdjson(pausedRes);
      const paused = pausedEvents.at(-1)!;
      assert.equal(paused.event, "awaiting_approval");
      const continuation = String(paused.patch.continuation ?? "");
      const pending = (paused.patch.pendingApprovals as Array<{ id: string }>) ?? [];
      assert.ok(continuation);

      const decisionRes = await fetch("http://127.0.0.1:3462/api/runs/decision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          continuation,
          operatorNonce: "integration-nonce-2",
          decisions: pending.map((step) => ({ stepId: step.id, decision: "approve" })),
        }),
      });
      assert.equal(decisionRes.ok, true);
      const decided = await readNdjson(decisionRes);
      assert.equal(decided.at(-1)?.event, "completed");
      assert.ok(decided.at(-1)?.patch.postmortem);

      const tampered = await fetch("http://127.0.0.1:3462/api/runs/decision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ continuation: `${continuation}x`, operatorNonce: "integration-nonce-2", decisions: [] }),
      });
      assert.equal(tampered.status, 400);

      const sessionA = [{
        id: "a1",
        faultClass: "cache_stampede",
        signalFingerprint: "cache_hit_collapse|miss_storm_log",
        successfulAction: "throttle_client",
        outcome: "resolved",
        service: "orders-api",
        title: "session A stampede",
        createdAt: "2026-12-01T00:00:00.000Z",
      }];
      const sessionB = [{
        id: "b1",
        faultClass: "memory_leak",
        signalFingerprint: "heap_growth|oom_restart",
        successfulAction: "rollback_deploy",
        outcome: "resolved",
        service: "billing-worker",
        title: "session B leak",
        createdAt: "2026-12-01T00:00:00.000Z",
      }];
      const [runA, runB] = await Promise.all([
        fetch("http://127.0.0.1:3461/api/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            customAlert: { title: "Orders stampede", service: "orders-api", summary: "orders-api cache hit rate collapsed after miss storm" },
            chaos: DEFAULT_CHAOS,
            engine: "builtin",
            operatorNonce: "integration-nonce-a",
            sessionMemory: sessionA,
          }),
        }),
        fetch("http://127.0.0.1:3462/api/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            customAlert: { title: "Billing leak", service: "billing-worker", summary: "billing-worker heap growth and OOM restarts after deploy" },
            chaos: DEFAULT_CHAOS,
            engine: "builtin",
            operatorNonce: "integration-nonce-b",
            sessionMemory: sessionB,
          }),
        }),
      ]);
      const eventsA = await readNdjson(runA);
      const eventsB = await readNdjson(runB);
      const blobA = JSON.stringify(eventsA);
      const blobB = JSON.stringify(eventsB);
      assert.equal(blobA.includes("session B leak"), false);
      assert.equal(blobB.includes("session A stampede"), false);

      const ingestRes = await fetch("http://127.0.0.1:3461/api/ingest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          receiver: "sre-pager",
          status: "firing",
          alerts: [{
            labels: { alertname: "KubePodCrashLooping", service: "billing-worker" },
            annotations: { description: "billing-worker CrashLoopBackOff after OOMKilled and heap growth" },
          }],
          operatorNonce: "integration-nonce-ingest",
        }),
      });
      assert.equal(ingestRes.ok, true);
      const ingestEvents = await readNdjson(ingestRes);
      assert.ok(ingestEvents.length > 2);
      assert.ok(["completed", "escalated", "awaiting_approval"].includes(ingestEvents.at(-1)?.event ?? ""));
    } finally {
      stopServer(first);
      stopServer(second);
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  });
});
