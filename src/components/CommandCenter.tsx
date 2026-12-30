"use client";

import Script from "next/script";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { JsonBlock } from "@/components/JsonBlock";
import { ModelReasoningPanel } from "@/components/ModelReasoningPanel";
import { RemediationDiff } from "@/components/RemediationDiff";
import { SignalCharts } from "@/components/SignalCharts";
import { TopologyGraph } from "@/components/TopologyGraph";
import { ALERTMANAGER_K8S_OOM_SAMPLE, NGINX_502_SAMPLE } from "@/ingest/samples";
import { renderOtlpTrace, renderPostmortemMarkdown, renderRunTrace } from "@/runtime/artifacts";
import type {
  AlertPayload,
  ChaosFlags,
  EngineMode,
  LlmProvider,
  MemoryRecord,
  RunSnapshot,
  StreamEvent,
  TraceEvent,
} from "@/lib/types";
import { DEFAULT_CHAOS } from "@/lib/types";

interface ScenarioSummary {
  id: string;
  title: string;
  service: string;
  severityHint: string;
  blurb: string;
  alert: AlertPayload;
}

type IntakeMode = "builtin" | "custom" | "webhook";

const TURNSTILE_SITEKEY = "0x4AAAAAAHI32HiOoZ5ehbz6";

type TurnstileWidgetId = string;
type TurnstileApi = {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string;
      appearance?: "always" | "execute" | "interaction-only";
      execution?: "render" | "execute";
      callback?: (token: string) => void;
      "error-callback"?: () => void;
      "expired-callback"?: () => void;
    },
  ) => TurnstileWidgetId;
  execute: (widgetId: TurnstileWidgetId) => void;
  reset: (widgetId: TurnstileWidgetId) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

export function CommandCenter() {
  const [scenarios, setScenarios] = useState<ScenarioSummary[]>([]);
  const memory = useSyncExternalStore(subscribeSessionMemory, loadSessionMemory, emptyMemory);
  const [continuation, setContinuation] = useState<string | null>(null);
  const [operatorNonce, setOperatorNonce] = useState<string>("");
  const nonceRef = useRef("");
  const approvalNonceRef = useRef("");
  const [selected, setSelected] = useState<string>("payment-429-cascade");
  const [mode, setMode] = useState<IntakeMode>("builtin");
  const modeRef = useRef<IntakeMode>("builtin");
  const [custom, setCustom] = useState<AlertPayload>({ title: "", service: "", summary: "", errorRate: 0.08, p99LatencyMs: 1200 });
  const [webhookText, setWebhookText] = useState(JSON.stringify(ALERTMANAGER_K8S_OOM_SAMPLE, null, 2));
  const [chaos, setChaos] = useState<ChaosFlags>(DEFAULT_CHAOS);
  const [engine, setEngine] = useState<EngineMode>("hosted");
  const [provider, setProvider] = useState<LlmProvider>("openai");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [run, setRun] = useState<RunSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const turnstileContainer = useRef<HTMLDivElement>(null);
  const turnstileWidgetId = useRef<TurnstileWidgetId | null>(null);
  const turnstileWaiter = useRef<{ resolve: (token: string) => void } | null>(null);

  useEffect(() => {
    if (!run?.modelCallStartedAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [run?.modelCallStartedAt]);

  useEffect(() => {
    void fetch("/api/scenarios")
      .then((res) => res.json())
      .then((data: { scenarios: ScenarioSummary[] }) => setScenarios(data.scenarios))
      .catch(() => setError("Unable to load scenarios"));
  }, []);

  function persistMemory(record?: MemoryRecord) {
    if (!record) return;
    const next = dedupeClientMemory([record, ...loadSessionMemory()]).slice(0, 50);
    localStorage.setItem("agentops-session-memory", JSON.stringify(next));
    window.dispatchEvent(new Event("agentops-memory"));
  }

  function nextNonce() {
    const nonce = crypto.randomUUID();
    nonceRef.current = nonce;
    setOperatorNonce(nonce);
    return nonce;
  }

  function setIntakeMode(next: IntakeMode) {
    modeRef.current = next;
    setMode(next);
  }

  function renderTurnstile() {
    if (!turnstileContainer.current || turnstileWidgetId.current !== null || !window.turnstile) return;
    turnstileWidgetId.current = window.turnstile.render(turnstileContainer.current, {
      sitekey: TURNSTILE_SITEKEY,
      appearance: "interaction-only",
      execution: "execute",
      callback: (token) => {
        turnstileWaiter.current?.resolve(token);
        turnstileWaiter.current = null;
      },
      "error-callback": () => {
        turnstileWaiter.current?.resolve("");
        turnstileWaiter.current = null;
      },
      "expired-callback": () => {
        turnstileWaiter.current?.resolve("");
        turnstileWaiter.current = null;
      },
    });
  }

  async function freshTurnstileToken(): Promise<string> {
    if (engine !== "hosted") return "";
    const started = Date.now();
    while (!window.turnstile && Date.now() - started < 8_000) {
      await new Promise((resolve) => window.setTimeout(resolve, 50));
    }
    renderTurnstile();
    const widgetId = turnstileWidgetId.current;
    if (!widgetId || !window.turnstile) return "";
    window.turnstile.reset(widgetId);
    const token = await new Promise<string>((resolve) => {
      const timer = window.setTimeout(() => {
        if (turnstileWaiter.current) {
          turnstileWaiter.current = null;
          resolve("");
        }
      }, 20_000);
      turnstileWaiter.current = {
        resolve: (value) => {
          window.clearTimeout(timer);
          resolve(value);
        },
      };
      window.turnstile?.execute(widgetId);
    });
    window.turnstile.reset(widgetId);
    return token;
  }

  async function startRun(scenarioId = selected, overrides?: { mode?: IntakeMode; webhookText?: string }) {
    const runMode = overrides?.mode ?? modeRef.current;
    const runWebhook = overrides?.webhookText ?? webhookText;
    setBusy(true);
    setError(null);
    setRun(null);
    const nonce = nextNonce();
    try {
      const byok = engine === "byok" ? { provider, apiKey, model } : undefined;
      const turnstileToken = await freshTurnstileToken();
      let res: Response;
      if (runMode === "webhook") {
        let payload: unknown = runWebhook;
        try { payload = JSON.parse(runWebhook) as unknown; } catch { payload = runWebhook; }
        res = await fetch("/api/ingest", {
          method: "POST",
          headers: { "content-type": "application/json", "x-agentops-session": sessionId() },
          body: JSON.stringify({ payload, chaos, engine, sessionMemory: loadSessionMemory(), byok, operatorNonce: nonce, turnstileToken }),
        });
      } else {
        const body = runMode === "custom"
          ? { customAlert: custom, chaos, engine, sessionMemory: loadSessionMemory(), byok, operatorNonce: nonce, turnstileToken }
          : { scenarioId, chaos, engine, sessionMemory: loadSessionMemory(), byok, operatorNonce: nonce, turnstileToken };
        res = await fetch("/api/runs", {
          method: "POST",
          headers: { "content-type": "application/json", "x-agentops-session": sessionId() },
          body: JSON.stringify(body),
        });
      }
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        throw new Error(data.error ?? "Failed to start run");
      }
      await readRunStream(res, (snapshot, event) => {
        setRun(snapshot);
        if (snapshot.continuation) {
          setContinuation(snapshot.continuation);
          approvalNonceRef.current = nonce;
        }
        if (event === "awaiting_approval") setBusy(false);
        if (event === "completed" || event === "escalated" || event === "failed") {
          setBusy(false);
          persistMemory(snapshot.memoryRecord);
        }
      });
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : "Run failed");
    }
  }

  async function decide(decision: "approve" | "reject") {
    if (!run || !continuation) return;
    setBusy(true);
    const approvalUsesModel = engine === "hosted" && !run.trace.some((event) => event.node === "llm-gateway" && event.kind === "llm");
    const turnstileToken = approvalUsesModel ? await freshTurnstileToken() : "";
    const res = await fetch("/api/runs/decision", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        continuation,
        operatorNonce: approvalNonceRef.current || nonceRef.current || operatorNonce,
        turnstileToken,
        decisions: run.pendingApprovals.map((step) => ({ stepId: step.id, decision, note })),
      }),
    });
    if (!res.ok) {
      const data = (await res.json()) as { error?: string };
      setError(data.error ?? "Decision failed");
      setBusy(false);
      return;
    }
    setNote("");
    await readRunStream(res, (snapshot, event) => {
      setRun(snapshot);
      if (event === "completed" || event === "escalated" || event === "failed") {
        setBusy(false);
        persistMemory(snapshot.memoryRecord);
      }
    });
  }

  function download(filename: string, contents: string, type: string) {
    const blob = new Blob([contents], { type });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  }

  const activeScenario = scenarios.find((item) => item.id === selected);

  return (
    <div className="space-y-3">
      <Script
        src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
        strategy="afterInteractive"
        onReady={renderTurnstile}
      />
      <section className="panel flex flex-wrap items-center gap-2 p-3">
        <div className="mr-2 text-xs font-semibold uppercase tracking-[0.14em] text-[#94a3b8]">3-Minute Judge Guided Tour</div>
        <button type="button" className="rounded border border-[#334155] px-2 py-1 text-xs" onClick={() => { setIntakeMode("builtin"); setSelected("payment-429-cascade"); void startRun("payment-429-cascade", { mode: "builtin" }); }}>
          1. Autonomous Causal Forensics
        </button>
        <button type="button" className="rounded border border-[#334155] px-2 py-1 text-xs" onClick={() => { setIntakeMode("builtin"); setSelected("schema-incompatible-rollback"); void startRun("schema-incompatible-rollback", { mode: "builtin" }); }}>
          2. Schema Guardrail & HITL Approval
        </button>
        <button type="button" className="rounded border border-[#334155] px-2 py-1 text-xs" onClick={() => {
          const sample = JSON.stringify(ALERTMANAGER_K8S_OOM_SAMPLE, null, 2);
          setIntakeMode("webhook");
          setWebhookText(sample);
          void startRun(selected, { mode: "webhook", webhookText: sample });
        }}>
          3. Simulated Webhook Ingest
        </button>
        <a className="rounded border border-[#334155] px-2 py-1 text-xs" href="/evals">Open 50-seed evals</a>
        <button
          type="button"
          disabled={busy}
          onClick={() => void startRun()}
          className="ml-auto rounded bg-[#38bdf8] px-3 py-1.5 text-sm font-semibold text-[#082f49] disabled:opacity-50"
        >
          {busy ? "Run in progress…" : "Launch incident run"}
        </button>
      </section>

      <div className="grid gap-3 xl:grid-cols-[300px_minmax(0,1fr)_380px]">
        <aside className="space-y-3">
          <section className="panel p-3">
            <div className="mb-2 flex gap-1 text-xs">
              {(["builtin", "custom", "webhook"] as IntakeMode[]).map((item) => (
                <button key={item} type="button" onClick={() => setIntakeMode(item)} className={`rounded px-2 py-1 ${mode === item ? "bg-[#1e293b] text-[#38bdf8]" : "text-[#94a3b8]"}`}>
                  {item === "builtin" ? "Scenarios" : item === "custom" ? "Custom" : "Paste Simulated Webhook / Log"}
                </button>
              ))}
            </div>
            {mode === "builtin" && (
              <>
              <p className="mb-2 text-[11px] text-[#94a3b8]">{scenarios.length || 8} built-in scenarios</p>
              <div className="space-y-1.5">
                {scenarios.map((scenario) => (
                  <button
                    key={scenario.id}
                    type="button"
                    onClick={() => setSelected(scenario.id)}
                    className={`w-full rounded border px-2 py-1.5 text-left ${selected === scenario.id ? "border-[#38bdf8] bg-[#0f172a]" : "border-[#334155]"}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[13px] font-medium leading-4">{scenario.title}</span>
                      <span className="chip badge-warn">{scenario.severityHint}</span>
                    </div>
                    {selected === scenario.id && <p className="mt-1 text-[11px] leading-4 text-[#94a3b8]">{scenario.blurb}</p>}
                  </button>
                ))}
              </div>
              </>
            )}
            {mode === "custom" && (
              <div className="space-y-2">
                <Field label="Title" value={custom.title} onChange={(title) => setCustom({ ...custom, title })} />
                <Field label="Service" value={custom.service} onChange={(service) => setCustom({ ...custom, service })} />
                <label className="block text-xs text-[#94a3b8]">
                  Summary
                  <textarea className="mt-1 w-full rounded border border-[#334155] bg-[#0b1220] p-2 text-sm" rows={4} value={custom.summary} onChange={(event) => setCustom({ ...custom, summary: event.target.value })} />
                </label>
              </div>
            )}
            {mode === "webhook" && (
              <div className="space-y-2">
                <div className="flex flex-wrap gap-1">
                  <button type="button" className="rounded border border-[#334155] px-2 py-1 text-[11px]" onClick={() => setWebhookText(JSON.stringify(ALERTMANAGER_K8S_OOM_SAMPLE, null, 2))}>
                    Sample: K8s CrashLoop/OOM
                  </button>
                  <button type="button" className="rounded border border-[#334155] px-2 py-1 text-[11px]" onClick={() => setWebhookText(JSON.stringify(NGINX_502_SAMPLE, null, 2))}>
                    Sample: Nginx 502 timeout
                  </button>
                </div>
                <textarea className="h-56 w-full rounded border border-[#334155] bg-[#0b1220] p-2 font-mono text-[11px]" value={webhookText} onChange={(event) => setWebhookText(event.target.value)} />
              </div>
            )}
          </section>

          <section className="panel p-3">
            <h2 className="mb-2 text-sm font-semibold">Chaos injection</h2>
            <Toggle label="Inject Tool Timeout" checked={chaos.injectToolTimeout} onChange={(injectToolTimeout) => setChaos({ ...chaos, injectToolTimeout })} />
            <Toggle label="Inject 429 Rate Limit" checked={chaos.injectRateLimit} onChange={(injectRateLimit) => setChaos({ ...chaos, injectRateLimit })} />
            <Toggle label="Inject Partial Telemetry Loss" checked={chaos.injectPartialTelemetryLoss} onChange={(injectPartialTelemetryLoss) => setChaos({ ...chaos, injectPartialTelemetryLoss })} />
            <Toggle label="Inject Sustained Outage" checked={chaos.injectSustainedOutage} onChange={(injectSustainedOutage) => setChaos({ ...chaos, injectSustainedOutage })} />
          </section>

          <section className="panel p-3">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-sm font-semibold">Engine</h2>
              <button type="button" className="text-xs text-[#38bdf8]" onClick={() => setSettingsOpen((value) => !value)}>Settings</button>
            </div>
            <p className="text-xs leading-5 text-[#94a3b8]">
              {engine === "byok" && apiKey
                ? "BYOK enabled. Model output is schema-validated, and the Safety Critic still decides execution."
                : engine === "builtin"
                  ? "Built-in Engine: deterministic baseline, no external LLM call."
                  : "Hosted model: Cloudflare Workers AI is attempted through the deployed proxy with no visitor API key. Invalid output, quota limits, a missing human check, or an unavailable model fall back to the Built-in Engine, and each trace step names the engine that produced it. Telemetry stays simulated."}
            </p>
            <p className="mt-2 text-xs leading-5 text-[#94a3b8]">Human check by Cloudflare Turnstile protects the free model quota.</p>
            <div ref={turnstileContainer} className="mt-2" />
            {settingsOpen && (
              <div className="mt-2 space-y-2">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={engine === "builtin"}
                    onChange={(event) => setEngine(event.target.checked ? "builtin" : "hosted")}
                  />
                  Use deterministic Built-in Engine only
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={engine === "byok"} onChange={(event) => setEngine(event.target.checked ? "byok" : "hosted")} />
                  Use BYOK LLM reasoning
                </label>
                <select className="w-full rounded border border-[#334155] bg-[#0b1220] p-2 text-sm" value={provider} onChange={(event) => setProvider(event.target.value as LlmProvider)}>
                  <option value="openai">OpenAI</option>
                  <option value="anthropic">Anthropic</option>
                  <option value="openrouter">OpenRouter</option>
                  <option value="xai">xAI Grok</option>
                </select>
                <input className="w-full rounded border border-[#334155] bg-[#0b1220] p-2 text-sm" placeholder="API key (this tab only)" type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} />
                <input className="w-full rounded border border-[#334155] bg-[#0b1220] p-2 text-sm" placeholder="Optional model override" value={model} onChange={(event) => setModel(event.target.value)} />
              </div>
            )}
            {error && <p className="mt-2 text-xs text-[#f87171]">{error}</p>}
          </section>
        </aside>

        <section className="space-y-3">
          <div className="panel p-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="text-[11px] uppercase tracking-[0.14em] text-[#94a3b8]">Active incident</div>
                <h1 className="mt-1 text-xl font-semibold">{run?.alert.title ?? activeScenario?.title ?? "Select a scenario"}</h1>
                <p className="mt-1 max-w-3xl text-sm text-[#94a3b8]">{run?.alert.summary ?? activeScenario?.alert.summary}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <span className="chip">{run?.engineLabel ?? "Hosted model"}</span>
                <span className="chip">simulated telemetry</span>
                <span className="chip">{run?.state ?? "IDLE"}</span>
                {run?.modelCallStartedAt ? (
                  <span className="chip">Model call pending · {now ? Math.max(0, Math.floor((now - run.modelCallStartedAt) / 1000)) : 0}s</span>
                ) : null}
                {run?.llmUsage && (
                  <span className="chip">
                    {run.llmUsage.totalTokens} tok
                    {run.llmUsage.billing === "free-allocation"
                      ? ` · ${formatNeurons(run.llmUsage.neurons ?? 0)} neurons · free allocation`
                      : ` · $${run.llmUsage.estimatedCostUsd}`}
                  </span>
                )}
              </div>
            </div>
            <div className="mt-3 grid gap-2 md:grid-cols-4">
              <Metric label="Latency" value={run ? `${run.metrics.totalLatencyMs} ms` : "—"} />
              <Metric label="Tool recovery" value={run ? (run.metrics.toolRecoveryRate == null ? "N/A" : `${Math.round(run.metrics.toolRecoveryRate * 100)}%`) : "—"} />
              <Metric label="Diagnostic calls" value={run ? String(run.metrics.diagnosticToolCalls ?? run.metrics.toolCalls) : "—"} />
              <Metric label="Approvals" value={run ? String(run.metrics.approvalsRequired) : "—"} />
            </div>
          </div>

          <ModelReasoningPanel run={run} />

          <div className="panel p-3">
            <h2 className="mb-2 text-sm font-semibold">Service topology</h2>
            <TopologyGraph view={run?.topologyView} />
          </div>

          <div className="panel p-3">
            <h2 className="mb-2 text-sm font-semibold">Golden signals</h2>
            <SignalCharts series={run?.seriesView} />
          </div>

          {run?.state === "AWAITING_APPROVAL" && (
            <div className="panel border-[#f59e0b] p-3">
              <h2 className="text-sm font-semibold text-[#f59e0b]">Human-in-the-loop approval required</h2>
              {run.pendingApprovals.map((step) => (
                <div key={step.id} className="mt-2 rounded border border-[#334155] p-2 text-sm">{step.action} → {step.target}</div>
              ))}
              <textarea className="mt-2 w-full rounded border border-[#334155] bg-[#0b1220] p-2 text-sm" placeholder="Optional audit note" value={note} onChange={(event) => setNote(event.target.value)} />
              <div className="mt-2 flex gap-2">
                <button type="button" className="rounded bg-[#38bdf8] px-3 py-1.5 text-sm font-semibold text-[#082f49]" onClick={() => void decide("approve")}>Approve</button>
                <button type="button" className="rounded bg-[#7f1d1d] px-3 py-1.5 text-sm font-semibold text-[#fecaca]" onClick={() => void decide("reject")}>Reject</button>
              </div>
            </div>
          )}

          <div className="grid gap-3 lg:grid-cols-2">
            <section className="panel p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">Root-cause hypotheses</h2>
                <span className="chip">{reasoningSource(run)}</span>
              </div>
              {(run?.hypotheses ?? []).map((hypothesis) => (
                <div key={hypothesis.id} className="mb-2 rounded border border-[#334155] p-2">
                  <div className="flex justify-between text-sm"><span>{hypothesis.title}</span><span className="font-mono text-xs">{Math.round(hypothesis.confidence * 100)}%</span></div>
                </div>
              ))}
            </section>
            <section className="panel p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">Remediation and guardrails</h2>
                <span className="chip">{reasoningSource(run)}</span>
              </div>
              {(run?.plan ?? []).map((step) => {
                const gate = run?.guardrails.find((item) => item.stepId === step.id);
                return (
                  <div key={step.id} className="mb-2 rounded border border-[#334155] p-2">
                    <div className="flex justify-between text-sm"><span>{step.action} → {step.target}</span><span className="chip">{gate?.derivedRisk ?? step.risk}</span></div>
                    {gate && <p className="mt-1 text-xs text-[#f59e0b]">{gate.verdict}: {gate.reason}</p>}
                  </div>
                );
              })}
            </section>
          </div>

          <RemediationDiff diff={run?.diffPreview} hazard={run?.hazardReview} />

          {run?.escalationBundle && (
            <section className="panel p-3">
              <h2 className="mb-2 text-sm font-semibold">Escalation bundle</h2>
              <p className="text-sm text-[#f59e0b]">{run.escalationBundle.reason}</p>
              <ul className="mt-2 list-disc pl-5 text-xs text-[#94a3b8]">
                {run.escalationBundle.missingEvidence.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </section>
          )}

          {run?.postmortem && (
            <section className="panel p-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">Postmortem</h2>
                <div className="flex gap-2">
                  <button type="button" className="rounded border border-[#334155] px-2 py-1 text-xs" onClick={() => download("postmortem.md", renderPostmortemMarkdown(run), "text/markdown")}>Download Markdown</button>
                  <button type="button" className="rounded border border-[#334155] px-2 py-1 text-xs" onClick={() => download("otlp-trace.json", JSON.stringify(renderOtlpTrace(run), null, 2), "application/json")}>Download OTLP Trace</button>
                  <button type="button" className="rounded border border-[#334155] px-2 py-1 text-xs" onClick={() => download("run-trace.json", JSON.stringify(renderRunTrace(run), null, 2), "application/json")}>Download Run Trace</button>
                </div>
              </div>
              <pre className="whitespace-pre-wrap font-mono text-xs leading-5 text-[#cbd5e1]">{run.postmortem}</pre>
            </section>
          )}
        </section>

        <aside className="panel flex max-h-[calc(100vh-8rem)] flex-col overflow-hidden p-3">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-semibold">Live agent trace</h2>
            <span className="font-mono text-xs text-[#94a3b8]">{run?.trace.length ?? 0} events</span>
          </div>
          <div className="space-y-2 overflow-auto pr-1">
            {(run?.trace ?? []).map((event) => (
              <TraceRow key={event.id} event={event} open={expanded === event.id} onToggle={() => setExpanded(expanded === event.id ? null : event.id)} />
            ))}
          </div>
          {run?.memoryEffect && (
            <p className="mt-2 text-xs text-[#94a3b8]">Memory effect: saved {run.memoryEffect.toolCallsSaved} tool call{run.memoryEffect.toolCallsSaved === 1 ? "" : "s"}; prior shift {run.memoryEffect.priorShift}.</p>
          )}
          {run?.breakers?.length ? (
            <p className="mt-1 font-mono text-[11px] text-[#94a3b8]">Breakers: {run.breakers.map((item) => `${item.tool}:${item.state}/${item.failures}`).join(" · ")}</p>
          ) : null}
          {memory.length > 0 && <p className="mt-1 text-[11px] text-[#64748b]">{memory.length} session memory records</p>}
        </aside>
      </div>
    </div>
  );
}

function Field({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <label className="block text-xs text-[#94a3b8]">
      {label}
      <input className="mt-1 w-full rounded border border-[#334155] bg-[#0b1220] p-2 text-sm text-white" value={value} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <label className="mb-2 flex items-center justify-between gap-3 text-sm">
      <span>{label}</span>
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
    </label>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded border border-[#334155] bg-[#0b1220] p-2">
      <div className="text-[11px] uppercase tracking-[0.14em] text-[#94a3b8]">{label}</div>
      <div className="mt-1 font-mono text-lg">{value}</div>
    </div>
  );
}

function formatNeurons(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return String(Number(value.toFixed(2)));
}

function reasoningSource(run: RunSnapshot | null): string {
  if (!run) return "Engine pending";
  const modelStep = [...run.trace].reverse().find((event) => event.node === "llm-gateway" && event.kind === "agent_end");
  if (modelStep?.engine) return modelStep.engine;
  const fallback = run.trace.find((event) => event.node === "llm-gateway" && (event.engine ?? "").includes("fallback"));
  if (fallback) return "Built-in Engine fallback";
  return "Built-in Engine";
}

function TraceRow({ event, open, onToggle }: { event: TraceEvent; open: boolean; onToggle: () => void }) {
  return (
    <button type="button" onClick={onToggle} className="w-full rounded border border-[#334155] bg-[#0b1220] p-2 text-left">
      <div className="flex items-center justify-between gap-2">
        <span className="break-words text-sm font-medium leading-5">{event.title}</span>
        <span className="shrink-0 font-mono text-[11px] text-[#94a3b8]">{event.latencyMs != null ? `${event.latencyMs}ms` : event.kind}</span>
      </div>
      <div className="mt-1 text-[11px] text-[#94a3b8]">{event.engine ?? String(event.meta?.engine ?? "Built-in Engine")} · {event.node}</div>
      {open && (
        <div className="mt-2 space-y-2">
          {event.input !== undefined && <JsonBlock value={event.input} />}
          {event.output !== undefined && <JsonBlock value={event.output} />}
        </div>
      )}
    </button>
  );
}

const EMPTY_MEMORY: MemoryRecord[] = [];
let memoryCache: MemoryRecord[] = EMPTY_MEMORY;
let memoryCacheRaw = "";

function emptyMemory(): MemoryRecord[] {
  return EMPTY_MEMORY;
}

function subscribeSessionMemory(onStoreChange: () => void) {
  window.addEventListener("storage", onStoreChange);
  window.addEventListener("agentops-memory", onStoreChange);
  return () => {
    window.removeEventListener("storage", onStoreChange);
    window.removeEventListener("agentops-memory", onStoreChange);
  };
}

function sessionId(): string {
  const existing = localStorage.getItem("agentops-session-id");
  if (existing && /^[a-zA-Z0-9_-]{8,80}$/.test(existing)) return existing;
  const created = crypto.randomUUID();
  localStorage.setItem("agentops-session-id", created);
  return created;
}

function loadSessionMemory(): MemoryRecord[] {
  if (typeof window === "undefined") return EMPTY_MEMORY;
  try {
    const raw = localStorage.getItem("agentops-session-memory") ?? "[]";
    if (raw === memoryCacheRaw) return memoryCache;
    memoryCacheRaw = raw;
    memoryCache = JSON.parse(raw) as MemoryRecord[];
    return memoryCache;
  } catch {
    return EMPTY_MEMORY;
  }
}

function dedupeClientMemory(records: MemoryRecord[]): MemoryRecord[] {
  const seen = new Set<string>();
  return records.filter((record) => {
    const key = `${record.faultClass}|${record.signalFingerprint}|${record.successfulAction}|${record.outcome}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function readRunStream(res: Response, onSnapshot: (snapshot: RunSnapshot, event: string) => void) {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("No response stream");
  const decoder = new TextDecoder();
  let buffer = "";
  let snapshot: RunSnapshot | null = null;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as StreamEvent;
      snapshot = { ...(snapshot ?? (event.patch as RunSnapshot)), ...(event.patch as RunSnapshot) };
      onSnapshot(snapshot, event.event);
    }
  }
}
