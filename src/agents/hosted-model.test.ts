import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { previewContinuation, resumeOrchestrator, runOrchestrator } from "@/agents/orchestrator";
import { resetHostedModelBreakerForTests } from "@/agents/hostedModel";
import { modelReasoningView } from "@/lib/modelReasoning";
import { POST as startRun } from "@/app/api/runs/route";
import { POST as ingestRun } from "@/app/api/ingest/route";
import { sql } from "@/lib/db";
import { openContinuation } from "@/runtime/continuation";
import { resetHostedModelQuotaStoreForTests } from "@/runtime/modelQuota";
import { resetRateLimitForTests } from "@/runtime/rateLimit";
import { DEFAULT_CHAOS, FAST_TIMING } from "@/lib/types";

const originalFetch = globalThis.fetch;
const originalProxy = process.env.AGENTOPS_AI_PROXY_URL;
const TEST_TICKET = "test-ticket.sig";
const VALID_TURNSTILE = "valid-turnstile-token";

function modelJson(planAction = "enable_circuit_breaker", target = "payments-gateway-processor") {
  return JSON.stringify({
    hypotheses: [
      {
        id: "dependency_rate_limit",
        title: "Payment processor returned HTTP 429",
        confidence: 0.81,
        rationale: "Evidence shows retry amplification against the payment dependency.",
        evidenceIds: [],
        contradictingEvidenceIds: [],
        contributions: [],
      },
    ],
    plan: [
      {
        id: "model_step",
        action: planAction,
        target,
        params: { dependency: target },
        risk: "medium",
        rationale: "Open a circuit breaker on the rate-limited dependency.",
        reversible: true,
      },
    ],
  });
}

function proxyOk(content: string, usage = { prompt_tokens: 120, completion_tokens: 80, neurons: 4.2 }) {
  return Response.json({
    model: "@cf/google/gemma-4-26b-a4b-it",
    latencyMs: 12,
    result: {
      choices: [{ message: { content, reasoning_content: "brief" }, finish_reason: "stop" }],
      usage,
    },
  });
}

function installModelFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes("workers.dev") && !url.includes("api.cloudflare.com") && !url.includes("/v1/ticket") && !url.includes("/v1/chat")) {
      return originalFetch(input, init);
    }
    if (url.includes("/v1/ticket")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { turnstileToken?: string };
      if (body.turnstileToken !== VALID_TURNSTILE) {
        return Response.json({ ok: false, error: "turnstile verification failed" }, { status: 401 });
      }
      return Response.json({ ok: true, ticket: TEST_TICKET, expiresAt: Math.floor(Date.now() / 1000) + 300 });
    }
    if (url.includes("/v1/chat") && new Headers(init?.headers).get("x-agentops-ticket") !== TEST_TICKET) {
      return Response.json({ error: "valid human-check ticket required" }, { status: 401 });
    }
    return handler(url, init);
  }) as typeof fetch;
}

async function quotaCalls(): Promise<{ daily: number; clients: number }> {
  const daily = await sql<{ calls: number }>("select calls from hosted_model_quota");
  const clients = await sql<{ calls: number }>("select calls from hosted_model_client_quota");
  return {
    daily: daily.reduce((sum, row) => sum + Number(row.calls), 0),
    clients: clients.reduce((sum, row) => sum + Number(row.calls), 0),
  };
}

async function readNdjson(res: Response) {
  const text = await res.text();
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { event: string; patch: Record<string, unknown> });
}

function lastEngineLabel(events: Array<{ patch: Record<string, unknown> }>): string {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const label = events[i]?.patch.engineLabel;
    if (typeof label === "string") return label;
  }
  return "";
}

beforeEach(async () => {
  resetRateLimitForTests();
  await resetHostedModelQuotaStoreForTests();
  resetHostedModelBreakerForTests();
  delete process.env.AGENTOPS_AI_PROXY_URL;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalProxy === undefined) delete process.env.AGENTOPS_AI_PROXY_URL;
  else process.env.AGENTOPS_AI_PROXY_URL = originalProxy;
});

describe("hosted model path", () => {
  it("records schema-validated model output and keeps the Safety Critic in charge", async () => {
    let calls = 0;
    installModelFetch((url, init) => {
      calls += 1;
      assert.match(url, /workers\.dev\/v1\/chat/);
      assert.equal(new Headers(init?.headers).get("x-agentops-client"), "agentops-autopilot");
      return proxyOk(modelJson());
    });
    const seen: string[] = [];
    const snap = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "hosted",
      timing: FAST_TIMING,
      autoApproveForEval: true,
      clientKey: "judge-model",
      hostedTicket: TEST_TICKET,
    }, {
      onEvent: (event) => {
        if (typeof event.patch.engineLabel === "string") seen.push(event.patch.engineLabel);
      },
    });
    assert.equal(seen[0], "Hosted model · Cloudflare Workers AI");
    assert.equal(seen[0]?.includes("fallback"), false);
    assert.equal(calls, 1);
    assert.equal(snap.engine, "hosted");
    assert.match(snap.engineLabel, /Cloudflare Workers AI/);
    const llm = snap.trace.find((event) => event.node === "llm-gateway");
    assert.ok(llm);
    assert.equal(llm?.engine, "Cloudflare Workers AI");
    assert.equal((llm?.output as { used?: boolean } | undefined)?.used, true);
    assert.ok(snap.trace.some((event) => event.engine === "Built-in Engine"));
    assert.match(JSON.stringify(llm?.output), /Payment processor returned HTTP 429/);
    assert.equal(snap.hypotheses[0]?.title, "Payment processor returned HTTP 429");
    assert.equal(snap.plan[0]?.action, "enable_circuit_breaker");
    assert.equal(snap.modelReasoning?.used, true);
    assert.equal(snap.modelReasoning?.proposedHypotheses[0]?.rationale, "Evidence shows retry amplification against the payment dependency.");
    assert.equal(snap.modelReasoning?.proposedHypotheses[0]?.confidence, 0.81);
    assert.equal(snap.modelReasoning?.proposedPlan[0]?.action, "enable_circuit_breaker");
    assert.ok(snap.guardrails.length > 0);
    assert.equal(snap.simulated, true);
    assert.equal(snap.llmUsage?.billing, "free-allocation");
    assert.equal(snap.llmUsage?.estimatedCostUsd, 0);
  });

  it("accepts schema-valid model JSON wrapped in markdown fences", async () => {
    installModelFetch(() => proxyOk("```json\n" + modelJson() + "\n```"));
    const snap = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "hosted",
      timing: FAST_TIMING,
      autoApproveForEval: true,
      clientKey: "judge-fenced-json",
      hostedTicket: TEST_TICKET,
    });
    assert.match(snap.engineLabel, /Cloudflare Workers AI/);
    assert.equal(snap.hypotheses[0]?.title, "Payment processor returned HTTP 429");
  });

  it("rejects invalid model output and finishes on the Built-in Engine", async () => {
    installModelFetch(() => proxyOk("not-json", { prompt_tokens: 10, completion_tokens: 4, neurons: 1 }));
    const baseline = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
      autoApproveForEval: true,
    });
    const snap = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "hosted",
      timing: FAST_TIMING,
      autoApproveForEval: true,
      clientKey: "judge-invalid",
      hostedTicket: TEST_TICKET,
    });
    assert.match(snap.engineLabel, /Built-in Engine fallback/);
    assert.equal(snap.plan[0]?.action, baseline.plan[0]?.action);
    assert.equal(snap.state, baseline.state);
    const llm = snap.trace.find((event) => event.node === "llm-gateway");
    assert.equal(llm?.engine, "Built-in Engine fallback");
    assert.equal((llm?.output as { engine?: string } | undefined)?.engine, "Built-in Engine");
  });

  it("rejects an unknown model action and keeps the deterministic plan", async () => {
    installModelFetch(() => proxyOk(modelJson("delete_database"), { prompt_tokens: 10, completion_tokens: 8, neurons: 1 }));
    const snap = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "hosted",
      timing: FAST_TIMING,
      autoApproveForEval: true,
      clientKey: "judge-unsafe",
      hostedTicket: TEST_TICKET,
    });
    assert.match(snap.engineLabel, /Built-in Engine fallback/);
    assert.notEqual(snap.plan[0]?.action, "delete_database");
  });

  it("rewrites a model-proposed schema rollback to the forward fix", async () => {
    installModelFetch(() => proxyOk(JSON.stringify({
      hypotheses: [{
        id: "bad_deploy",
        title: "Schema migration broke writes",
        confidence: 0.77,
        rationale: "Model proposed a rollback.",
        evidenceIds: [],
        contradictingEvidenceIds: [],
        contributions: [],
      }],
      plan: [{
        id: "model_rollback",
        action: "rollback_deploy",
        target: "orders-writer",
        params: { toVersion: "previous" },
        risk: "high",
        rationale: "kubectl rollout undo deploy/orders-writer",
        reversible: true,
      }],
    }), { prompt_tokens: 20, completion_tokens: 20, neurons: 1 }));
    const snap = await runOrchestrator({
      scenarioId: "schema-incompatible-rollback",
      chaos: DEFAULT_CHAOS,
      engine: "hosted",
      timing: FAST_TIMING,
      clientKey: "judge-schema",
      hostedTicket: TEST_TICKET,
    });
    assert.equal(snap.plan[0]?.action, "forward_fix_schema");
    assert.equal(snap.modelReasoning?.proposedPlan[0]?.action, "rollback_deploy");
    assert.equal(snap.modelReasoning?.proposedPlan[0]?.rationale, "kubectl rollout undo deploy/orders-writer");
    const blocked = modelReasoningView(snap)?.rows.find((row) => row.status === "blocked");
    assert.equal(blocked?.subject, "rollback_deploy → orders-writer");
    assert.match(blocked?.policy ?? "", /P_SCHEMA_COMPAT/);
    assert.equal(JSON.stringify(snap.plan).includes("kubectl rollout undo"), false);
    assert.equal(snap.state, "AWAITING_APPROVAL");
    assert.ok(snap.continuation);
    const payload = await openContinuation(snap.continuation!);
    const preview = await previewContinuation(payload);
    assert.equal(preview.plan[0]?.action, "forward_fix_schema");
    const resumed = await resumeOrchestrator({
      continuation: payload,
      decisions: snap.pendingApprovals.map((step) => ({ stepId: step.id, decision: "approve" })),
      timing: FAST_TIMING,
    });
    assert.equal(resumed.id, snap.id);
    assert.equal(resumed.plan[0]?.action, "forward_fix_schema");
    assert.equal(resumed.modelReasoning?.proposedPlan[0]?.action, "rollback_deploy");
    assert.equal(resumed.modelReasoning?.proposedPlan[0]?.rationale, "kubectl rollout undo deploy/orders-writer");
  });

  it("falls back when the provider returns HTTP 429", async () => {
    installModelFetch(() => new Response("rate limited", { status: 429 }));
    const snap = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "hosted",
      timing: FAST_TIMING,
      autoApproveForEval: true,
      clientKey: "judge-429",
      hostedTicket: TEST_TICKET,
    });
    assert.match(snap.engineLabel, /HTTP 429/);
    assert.ok(snap.state === "RESOLVED" || snap.state === "AWAITING_APPROVAL" || snap.state === "ESCALATED");
    assert.equal(snap.error, undefined);
  });

  it("falls back when the proxy returns HTTP 502", async () => {
    installModelFetch(() => new Response("model error", { status: 502 }));
    const snap = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "hosted",
      timing: FAST_TIMING,
      autoApproveForEval: true,
      clientKey: "judge-502",
      hostedTicket: TEST_TICKET,
    });
    assert.match(snap.engineLabel, /HTTP 502/);
    assert.equal(snap.state, "RESOLVED");
  });

  it("falls back when the proxy is disabled and Cloudflare credentials are absent", async () => {
    process.env.AGENTOPS_AI_PROXY_URL = "off";
    let calls = 0;
    installModelFetch(() => {
      calls += 1;
      return new Response("should not be called", { status: 500 });
    });
    const snap = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "hosted",
      timing: FAST_TIMING,
      autoApproveForEval: true,
      hostedTicket: TEST_TICKET,
    });
    assert.equal(calls, 0);
    assert.match(snap.engineLabel, /proxy is disabled/);
    assert.equal(snap.state, "RESOLVED");
  });

  it("keeps the fallback engine label after schema approval replay", async () => {
    process.env.AGENTOPS_AI_PROXY_URL = "off";
    let calls = 0;
    installModelFetch(() => {
      calls += 1;
      return new Response("should not be called", { status: 500 });
    });
    const paused = await runOrchestrator({
      scenarioId: "schema-incompatible-rollback",
      chaos: DEFAULT_CHAOS,
      engine: "hosted",
      timing: FAST_TIMING,
      hostedTicket: TEST_TICKET,
    });
    assert.equal(paused.state, "AWAITING_APPROVAL");
    assert.match(paused.engineLabel, /proxy is disabled/);
    assert.ok(paused.continuation);
    const payload = await openContinuation(paused.continuation!);
    assert.equal(payload.modelAttempt?.used, false);
    assert.match(payload.engineLabel ?? "", /proxy is disabled/);
    const resumed = await resumeOrchestrator({
      continuation: payload,
      decisions: paused.pendingApprovals.map((step) => ({ stepId: step.id, decision: "approve" })),
      timing: FAST_TIMING,
    });
    assert.equal(calls, 0);
    assert.equal(resumed.id, paused.id);
    assert.equal(resumed.state, "RESOLVED");
    assert.match(resumed.engineLabel, /proxy is disabled/);
    assert.equal(resumed.engineLabel.includes("Cloudflare Workers AI"), false);
    const llm = resumed.trace.find((event) => event.node === "llm-gateway");
    assert.equal(llm?.engine, "Built-in Engine fallback");
    assert.equal((llm?.output as { used?: boolean } | undefined)?.used, false);
    assert.match(resumed.postmortem ?? "", /proxy is disabled/);
  });

  it("stops calling the shared model after the per-visitor limit", async () => {
    let calls = 0;
    installModelFetch(() => {
      calls += 1;
      return proxyOk(modelJson(), { prompt_tokens: 12, completion_tokens: 8, neurons: 1 });
    });
    for (let i = 0; i < 3; i += 1) {
      const snap = await runOrchestrator({
        scenarioId: "payment-429-cascade",
        chaos: DEFAULT_CHAOS,
        engine: "hosted",
        timing: FAST_TIMING,
        autoApproveForEval: true,
        clientKey: "judge-quota",
        hostedTicket: TEST_TICKET,
      });
      assert.match(snap.engineLabel, /Cloudflare Workers AI/);
    }
    const limited = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "hosted",
      timing: FAST_TIMING,
      autoApproveForEval: true,
      clientKey: "judge-quota",
      hostedTicket: TEST_TICKET,
    });
    assert.equal(calls, 3);
    assert.match(limited.engineLabel, /per-visitor hosted model limit reached/);
    assert.equal(limited.state, "RESOLVED");
  });

  it("does not call the hosted model for the Built-in Engine eval path", async () => {
    let calls = 0;
    installModelFetch(() => {
      calls += 1;
      return new Response("eval path must stay deterministic", { status: 500 });
    });
    const snap = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
      autoApproveForEval: true,
    });
    assert.equal(calls, 0);
    assert.equal(snap.engine, "builtin");
    assert.match(snap.engineLabel, /no external LLM call/);
  });

  it("does not reserve quota or call the model without a human-check ticket", async () => {
    let chatCalls = 0;
    let ticketCalls = 0;
    installModelFetch((url) => {
      if (url.includes("/v1/chat")) chatCalls += 1;
      return proxyOk(modelJson());
    });
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/v1/ticket")) ticketCalls += 1;
      return original(input, init);
    }) as typeof fetch;
    const snap = await runOrchestrator({
      scenarioId: "payment-429-cascade",
      chaos: DEFAULT_CHAOS,
      engine: "hosted",
      timing: FAST_TIMING,
      autoApproveForEval: true,
      clientKey: "judge-no-ticket",
    });
    assert.equal(ticketCalls, 0);
    assert.equal(chatCalls, 0);
    assert.deepEqual(await quotaCalls(), { daily: 0, clients: 0 });
    assert.equal(snap.engineLabel, "Built-in Engine fallback (human check not completed)");
    assert.equal(snap.modelReasoning?.used, false);
    assert.equal(snap.modelReasoning?.fallbackReason, "human check not completed");
    assert.deepEqual(snap.modelReasoning?.proposedHypotheses, []);
    assert.deepEqual(snap.modelReasoning?.proposedPlan, []);
  });

  it("rejects a hosted run without a valid ticket before quota or the model", async () => {
    let chatCalls = 0;
    installModelFetch((url) => {
      if (url.includes("/v1/chat")) chatCalls += 1;
      return proxyOk(modelJson());
    });
    const missing = await startRun(new Request("http://local/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.10" },
      body: JSON.stringify({
        scenarioId: "payment-429-cascade",
        chaos: DEFAULT_CHAOS,
        engine: "hosted",
        operatorNonce: "human-check-missing",
      }),
    }));
    assert.equal(missing.ok, true);
    const missingEvents = await readNdjson(missing);
    assert.equal(lastEngineLabel(missingEvents), "Built-in Engine fallback (human check not completed)");
    assert.equal(chatCalls, 0);
    assert.deepEqual(await quotaCalls(), { daily: 0, clients: 0 });

    const forged = await startRun(new Request("http://local/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.11" },
      body: JSON.stringify({
        scenarioId: "payment-429-cascade",
        chaos: DEFAULT_CHAOS,
        engine: "hosted",
        operatorNonce: "human-check-forged",
        turnstileToken: "forged-turnstile-token",
      }),
    }));
    assert.equal(forged.ok, true);
    const forgedEvents = await readNdjson(forged);
    assert.equal(lastEngineLabel(forgedEvents), "Built-in Engine fallback (human check not completed)");
    assert.equal(chatCalls, 0);
    assert.deepEqual(await quotaCalls(), { daily: 0, clients: 0 });
  });

  it("runs the hosted model after a valid Turnstile ticket", async () => {
    let chatCalls = 0;
    let sawTicket = false;
    let sawRemoteIp = false;
    installModelFetch((url, init) => {
      if (url.includes("/v1/chat")) {
        chatCalls += 1;
        sawTicket = new Headers(init?.headers).get("x-agentops-ticket") === TEST_TICKET;
      }
      return proxyOk(modelJson());
    });
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/v1/ticket")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { remoteip?: string };
        sawRemoteIp = body.remoteip === "203.0.113.12";
      }
      return original(input, init);
    }) as typeof fetch;
    const res = await startRun(new Request("http://local/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.12" },
      body: JSON.stringify({
        scenarioId: "payment-429-cascade",
        chaos: DEFAULT_CHAOS,
        engine: "hosted",
        operatorNonce: "human-check-valid",
        turnstileToken: VALID_TURNSTILE,
      }),
    }));
    assert.equal(res.ok, true);
    const events = await readNdjson(res);
    assert.match(lastEngineLabel(events), /Cloudflare Workers AI/);
    assert.equal(chatCalls, 1);
    assert.equal(sawTicket, true);
    assert.equal(sawRemoteIp, true);
    const quota = await quotaCalls();
    assert.equal(quota.daily, 1);
    assert.ok(quota.clients >= 1);
  });

  it("does not reserve quota for hosted ingest without a valid ticket", async () => {
    let chatCalls = 0;
    installModelFetch((url) => {
      if (url.includes("/v1/chat")) chatCalls += 1;
      return proxyOk(modelJson());
    });
    const res = await ingestRun(new Request("http://local/api/ingest", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.13" },
      body: JSON.stringify({
        payload: {
          title: "Payment processor 429",
          service: "payments-gateway",
          summary: "Upstream payment processor returned HTTP 429 and retries amplified.",
        },
        engine: "hosted",
        operatorNonce: "human-check-ingest",
      }),
    }));
    assert.equal(res.ok, true);
    const events = await readNdjson(res);
    assert.equal(lastEngineLabel(events), "Built-in Engine fallback (human check not completed)");
    assert.equal(chatCalls, 0);
    assert.deepEqual(await quotaCalls(), { daily: 0, clients: 0 });
  });
});
