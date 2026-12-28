"use client";

import { useEffect, useMemo, useState } from "react";
import { JsonBlock } from "@/components/JsonBlock";
import type {
  AlertPayload,
  ChaosFlags,
  EngineMode,
  IncidentMemoryRecord,
  LlmProvider,
  RunSnapshot,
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

const DAG_NODES = [
  { id: "triage-agent", label: "Triage" },
  { id: "investigator-agent", label: "Investigator" },
  { id: "memory", label: "Memory" },
  { id: "root-cause-agent", label: "Root Cause" },
  { id: "remediation-planner", label: "Planner" },
  { id: "safety-critic", label: "Safety Critic" },
  { id: "hitl-gate", label: "HITL Gate" },
  { id: "executor", label: "Executor" },
  { id: "verifier", label: "Verifier" },
];

export function CommandCenter() {
  const [scenarios, setScenarios] = useState<ScenarioSummary[]>([]);
  const [memory, setMemory] = useState<IncidentMemoryRecord[]>([]);
  const [selected, setSelected] = useState<string>("checkout-canary-5xx");
  const [customMode, setCustomMode] = useState(false);
  const [custom, setCustom] = useState<AlertPayload>({
    title: "",
    service: "",
    summary: "",
    errorRate: 0.08,
    p99LatencyMs: 1200,
  });
  const [chaos, setChaos] = useState<ChaosFlags>(DEFAULT_CHAOS);
  const [engine, setEngine] = useState<EngineMode>("builtin");
  const [provider, setProvider] = useState<LlmProvider>("openai");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [run, setRun] = useState<RunSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [note, setNote] = useState("");

  useEffect(() => {
    void fetch("/api/scenarios")
      .then((res) => res.json())
      .then((data: { scenarios: ScenarioSummary[] }) => setScenarios(data.scenarios))
      .catch(() => setError("Unable to load scenarios"));
    void refreshMemory();
  }, []);

  async function refreshMemory() {
    const res = await fetch("/api/memory");
    const data = (await res.json()) as { records: IncidentMemoryRecord[] };
    setMemory(data.records);
  }

  async function startRun() {
    setBusy(true);
    setError(null);
    setRun(null);
    try {
      const payload = customMode
        ? { customAlert: custom, chaos, engine, byok: engine === "byok" ? { provider, apiKey, model } : undefined }
        : { scenarioId: selected, chaos, engine, byok: engine === "byok" ? { provider, apiKey, model } : undefined };
      const res = await fetch("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as { run?: RunSnapshot; error?: string };
      if (!res.ok || !data.run) throw new Error(data.error ?? "Failed to start run");
      setRun(data.run);
      const source = new EventSource(`/api/runs/${data.run.id}/stream`);
      let finished = false;
      source.onmessage = (event) => {
        const parsed = JSON.parse(event.data) as { type: string; run?: RunSnapshot };
        if (parsed.run) setRun((current) => preferNewerRun(current, parsed.run!));
        if (parsed.type === "done") {
          finished = true;
          source.close();
          setBusy(false);
          void refreshMemory();
        }
      };
      source.onerror = () => {
        source.close();
        if (!finished) void pollRun(data.run!.id);
      };
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : "Run failed");
    }
  }

  async function pollRun(id: string) {
    await pollUntilSettled(id);
  }

  async function pollUntilSettled(id: string) {
    for (let i = 0; i < 120; i += 1) {
      const res = await fetch(`/api/runs/${id}`);
      const data = (await res.json()) as { run?: RunSnapshot };
      if (data.run) setRun((current) => preferNewerRun(current, data.run!));
      if (data.run && ["RESOLVED", "ESCALATED", "FAILED"].includes(data.run.state)) {
        setBusy(false);
        void refreshMemory();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    setBusy(false);
  }

  async function decide(decision: "approve" | "reject") {
    if (!run) return;
    const res = await fetch(`/api/runs/${run.id}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        decisions: run.pendingApprovals.map((step) => ({ stepId: step.id, decision, note })),
      }),
    });
    const data = (await res.json()) as { run?: RunSnapshot; error?: string };
    if (!res.ok) {
      setError(data.error ?? "Decision failed");
      return;
    }
    if (data.run) setRun((current) => preferNewerRun(current, data.run!));
    setNote("");
    await pollUntilSettled(run.id);
  }

  const activeScenario = scenarios.find((item) => item.id === selected);
  const dagStatus = useMemo(() => nodeStatus(run), [run]);

  return (
    <div className="grid gap-4 xl:grid-cols-[300px_minmax(0,1fr)_380px]">
      <aside className="space-y-4">
        <section className="panel p-4">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold">Incident scenarios</h2>
            <button
              className="text-xs text-[#3ee0c5]"
              onClick={() => setCustomMode((value) => !value)}
              type="button"
            >
              {customMode ? "Use built-in" : "Custom builder"}
            </button>
          </div>
          {!customMode ? (
            <div className="space-y-2">
              {scenarios.map((scenario) => (
                <button
                  key={scenario.id}
                  type="button"
                  onClick={() => setSelected(scenario.id)}
                  className={`w-full rounded-xl border p-3 text-left ${
                    selected === scenario.id ? "border-[#3ee0c5] bg-[#10241f]" : "border-[#1d3148] bg-[#0b1520]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium">{scenario.title}</span>
                    <span className="chip text-[#ffb020]">{scenario.severityHint}</span>
                  </div>
                  <p className="mt-1 text-xs leading-5 text-[#8aa0b8]">{scenario.blurb}</p>
                </button>
              ))}
            </div>
          ) : (
            <div className="space-y-2">
              <Field label="Title" value={custom.title} onChange={(title) => setCustom({ ...custom, title })} />
              <Field label="Service" value={custom.service} onChange={(service) => setCustom({ ...custom, service })} />
              <label className="block text-xs text-[#8aa0b8]">
                Summary
                <textarea
                  className="mt-1 w-full rounded-lg border border-[#1d3148] bg-[#08111b] p-2 text-sm text-white"
                  rows={4}
                  value={custom.summary}
                  onChange={(event) => setCustom({ ...custom, summary: event.target.value })}
                />
              </label>
              <Field
                label="Error rate (0-1)"
                value={String(custom.errorRate ?? "")}
                onChange={(value) => setCustom({ ...custom, errorRate: Number(value) })}
              />
              <Field
                label="p99 latency ms"
                value={String(custom.p99LatencyMs ?? "")}
                onChange={(value) => setCustom({ ...custom, p99LatencyMs: Number(value) })}
              />
              <p className="text-[11px] leading-4 text-[#8aa0b8]">
                Custom alerts are classified from the payload. Telemetry is synthesized from the closest incident family and labeled as simulated.
              </p>
            </div>
          )}
        </section>

        <section className="panel p-4">
          <h2 className="mb-3 text-sm font-semibold">Chaos / fault injection</h2>
          <Toggle
            label="Inject Tool Timeout"
            checked={chaos.injectToolTimeout}
            onChange={(injectToolTimeout) => setChaos({ ...chaos, injectToolTimeout })}
          />
          <Toggle
            label="Inject 429 Rate Limit"
            checked={chaos.injectRateLimit}
            onChange={(injectRateLimit) => setChaos({ ...chaos, injectRateLimit })}
          />
          <Toggle
            label="Inject Partial Telemetry Loss"
            checked={chaos.injectPartialTelemetryLoss}
            onChange={(injectPartialTelemetryLoss) => setChaos({ ...chaos, injectPartialTelemetryLoss })}
          />
        </section>

        <section className="panel p-4">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-semibold">Engine</h2>
            <button type="button" className="text-xs text-[#3ee0c5]" onClick={() => setSettingsOpen((value) => !value)}>
              Settings
            </button>
          </div>
          <p className="text-xs leading-5 text-[#8aa0b8]">
            {engine === "byok" && apiKey
              ? "BYOK enabled. If the LLM call fails, the Built-in Engine takes over."
              : "Built-in Engine: deterministic multi-agent orchestration. No external LLM call is made."}
          </p>
          {settingsOpen && (
            <div className="mt-3 space-y-2">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={engine === "byok"}
                  onChange={(event) => setEngine(event.target.checked ? "byok" : "builtin")}
                />
                Use BYOK LLM reasoning
              </label>
              <select
                className="w-full rounded-lg border border-[#1d3148] bg-[#08111b] p-2 text-sm"
                value={provider}
                onChange={(event) => setProvider(event.target.value as LlmProvider)}
              >
                <option value="openai">OpenAI</option>
                <option value="anthropic">Anthropic</option>
              </select>
              <input
                className="w-full rounded-lg border border-[#1d3148] bg-[#08111b] p-2 text-sm"
                placeholder="API key (kept in this tab only)"
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
              />
              <input
                className="w-full rounded-lg border border-[#1d3148] bg-[#08111b] p-2 text-sm"
                placeholder="Optional model override"
                value={model}
                onChange={(event) => setModel(event.target.value)}
              />
            </div>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => void startRun()}
            className="mt-4 w-full rounded-xl bg-[#3ee0c5] px-3 py-2 text-sm font-semibold text-[#06201b] disabled:opacity-50"
          >
            {busy ? "Run in progress…" : "Launch incident run"}
          </button>
          {error && <p className="mt-2 text-xs text-[#ff5d6c]">{error}</p>}
        </section>
      </aside>

      <section className="space-y-4">
        <div className="panel p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="text-xs uppercase tracking-[0.16em] text-[#8aa0b8]">Active incident</div>
              <h1 className="mt-1 text-2xl font-semibold">
                {run?.alert.title ?? (customMode ? custom.title || "Custom incident" : activeScenario?.title ?? "Select a scenario")}
              </h1>
              <p className="mt-2 max-w-3xl text-sm leading-6 text-[#8aa0b8]">
                {run?.alert.summary ?? (customMode ? custom.summary : activeScenario?.alert.summary)}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <span className="chip text-[#3ee0c5]">{run?.engineLabel ?? "Built-in Engine"}</span>
              <span className="chip">{run?.state ?? "IDLE"}</span>
              {run?.triage && <span className="chip text-[#ffb020]">{run.triage.severity}</span>}
            </div>
          </div>
          <div className="mt-4 grid gap-3 md:grid-cols-4">
            <Metric label="Latency" value={run ? `${run.metrics.totalLatencyMs} ms` : "—"} />
            <Metric label="Tool recovery" value={run ? `${Math.round(run.metrics.toolRecoveryRate * 100)}%` : "—"} />
            <Metric label="Memory hits" value={run ? String(run.memoryHits.length) : "—"} />
            <Metric label="Approvals" value={run ? String(run.metrics.approvalsRequired) : "—"} />
          </div>
        </div>

        <div className="panel p-4">
          <h2 className="mb-3 text-sm font-semibold">Agent DAG</h2>
          <div className="flex flex-wrap gap-2">
            {DAG_NODES.map((node, index) => (
              <div key={node.id} className="flex items-center gap-2">
                <div
                  className={`rounded-lg border px-3 py-2 text-xs ${
                    dagStatus[node.id] === "done"
                      ? "border-[#1a6f64] bg-[#10241f] text-[#3ee0c5]"
                      : dagStatus[node.id] === "active"
                        ? "border-[#ffb020] bg-[#2a2110] text-[#ffb020]"
                        : "border-[#1d3148] text-[#8aa0b8]"
                  }`}
                >
                  {node.label}
                </div>
                {index < DAG_NODES.length - 1 && <span className="text-[#34506c]">→</span>}
              </div>
            ))}
          </div>
        </div>

        {run?.state === "AWAITING_APPROVAL" && (
          <div className="panel border-[#ffb020] p-4">
            <h2 className="text-sm font-semibold text-[#ffb020]">Human-in-the-loop approval required</h2>
            <p className="mt-1 text-sm text-[#8aa0b8]">
              High-risk actions are paused. Approve or reject to write an audit record before execution.
            </p>
            <div className="mt-3 space-y-2">
              {run.pendingApprovals.map((step) => (
                <div key={step.id} className="rounded-lg border border-[#1d3148] p-3">
                  <div className="text-sm font-medium">
                    {step.action} → {step.target}
                  </div>
                  <p className="text-xs text-[#8aa0b8]">{step.rationale}</p>
                </div>
              ))}
            </div>
            <textarea
              className="mt-3 w-full rounded-lg border border-[#1d3148] bg-[#08111b] p-2 text-sm"
              placeholder="Optional audit note"
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
            <div className="mt-3 flex gap-2">
              <button type="button" className="rounded-lg bg-[#3ee0c5] px-3 py-2 text-sm font-semibold text-[#06201b]" onClick={() => void decide("approve")}>
                Approve
              </button>
              <button type="button" className="rounded-lg bg-[#3a1720] px-3 py-2 text-sm font-semibold text-[#ff5d6c]" onClick={() => void decide("reject")}>
                Reject
              </button>
            </div>
          </div>
        )}

        <div className="grid gap-4 lg:grid-cols-2">
          <section className="panel p-4">
            <h2 className="mb-3 text-sm font-semibold">Root-cause hypotheses</h2>
            <div className="space-y-2">
              {(run?.hypotheses ?? []).map((hypothesis) => (
                <div key={hypothesis.id} className="rounded-lg border border-[#1d3148] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium">{hypothesis.title}</span>
                    <span className="font-mono text-xs text-[#3ee0c5]">{Math.round(hypothesis.confidence * 100)}%</span>
                  </div>
                  <p className="mt-1 text-xs text-[#8aa0b8]">{hypothesis.rationale}</p>
                  <p className="mt-1 font-mono text-[11px] text-[#9b8cff]">
                    evidence: {hypothesis.evidenceIds.join(", ") || "none"}
                  </p>
                </div>
              ))}
              {!run?.hypotheses.length && <p className="text-sm text-[#8aa0b8]">Launch a run to populate ranked hypotheses.</p>}
            </div>
          </section>
          <section className="panel p-4">
            <h2 className="mb-3 text-sm font-semibold">Remediation & guardrails</h2>
            <div className="space-y-2">
              {(run?.plan ?? []).map((step) => {
                const gate = run?.guardrails.find((item) => item.stepId === step.id);
                return (
                  <div key={step.id} className="rounded-lg border border-[#1d3148] p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium">
                        {step.action} → {step.target}
                      </span>
                      <span className="chip">{step.risk}</span>
                    </div>
                    <p className="mt-1 text-xs text-[#8aa0b8]">{step.rationale}</p>
                    {gate && (
                      <p className="mt-1 text-xs text-[#ffb020]">
                        {gate.verdict}: {gate.reason}
                      </p>
                    )}
                  </div>
                );
              })}
              {!run?.plan.length && <p className="text-sm text-[#8aa0b8]">The planner writes concrete actions after diagnosis.</p>}
            </div>
          </section>
        </div>

        {run?.postmortem && (
          <section className="panel p-4">
            <h2 className="mb-2 text-sm font-semibold">Postmortem</h2>
            <pre className="whitespace-pre-wrap font-mono text-xs leading-5 text-[#c5d5e6]">{run.postmortem}</pre>
          </section>
        )}

        <section className="panel p-4">
          <h2 className="mb-3 text-sm font-semibold">Incident memory</h2>
          <div className="grid gap-2 md:grid-cols-2">
            {memory.slice(0, 6).map((record) => (
              <div key={record.id} className="rounded-lg border border-[#1d3148] p-3">
                <div className="text-sm font-medium">{record.title}</div>
                <p className="mt-1 text-xs text-[#8aa0b8]">{record.rootCause}</p>
              </div>
            ))}
          </div>
        </section>
      </section>

      <aside className="panel flex max-h-[calc(100vh-7rem)] flex-col overflow-hidden p-4">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold">Live agent trace</h2>
          <span className="font-mono text-xs text-[#8aa0b8]">{run?.trace.length ?? 0} events</span>
        </div>
        <div className="space-y-2 overflow-auto pr-1">
          {(run?.trace ?? []).map((event) => (
            <TraceRow
              key={event.id}
              event={event}
              open={expanded === event.id}
              onToggle={() => setExpanded(expanded === event.id ? null : event.id)}
            />
          ))}
          {!run && <p className="text-sm text-[#8aa0b8]">Trace events stream here as each agent and tool runs.</p>}
        </div>
      </aside>
    </div>
  );
}

function Field({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <label className="block text-xs text-[#8aa0b8]">
      {label}
      <input
        className="mt-1 w-full rounded-lg border border-[#1d3148] bg-[#08111b] p-2 text-sm text-white"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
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
    <div className="rounded-xl border border-[#1d3148] bg-[#0b1520] p-3">
      <div className="text-[11px] uppercase tracking-[0.14em] text-[#8aa0b8]">{label}</div>
      <div className="mt-1 font-mono text-lg">{value}</div>
    </div>
  );
}

function TraceRow({ event, open, onToggle }: { event: TraceEvent; open: boolean; onToggle: () => void }) {
  return (
    <button type="button" onClick={onToggle} className="w-full rounded-lg border border-[#1d3148] bg-[#0b1520] p-2 text-left">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">{event.title}</span>
        <span className="font-mono text-[10px] text-[#8aa0b8]">{event.latencyMs != null ? `${event.latencyMs}ms` : event.kind}</span>
      </div>
      <div className="mt-1 font-mono text-[10px] text-[#6f879f]">
        #{event.seq} · {event.node} · {event.state}
      </div>
      {open && (
        <div className="mt-2 space-y-2">
          {event.input !== undefined && <JsonBlock value={event.input} />}
          {event.output !== undefined && <JsonBlock value={event.output} />}
          {event.meta !== undefined && <JsonBlock value={event.meta} />}
        </div>
      )}
    </button>
  );
}

function preferNewerRun(current: RunSnapshot | null, next: RunSnapshot): RunSnapshot {
  if (!current || current.id !== next.id) return next;
  const terminal = (state: string) => state === "RESOLVED" || state === "ESCALATED" || state === "FAILED";
  if (terminal(current.state) && !terminal(next.state)) return current;
  if (current.trace.length > next.trace.length) return current;
  return next;
}

function nodeStatus(run: RunSnapshot | null): Record<string, "idle" | "active" | "done"> {
  const status: Record<string, "idle" | "active" | "done"> = {};
  for (const node of DAG_NODES) status[node.id] = "idle";
  if (!run) return status;
  const seen = new Set(run.trace.map((event) => event.node));
  for (const node of DAG_NODES) {
    if (seen.has(node.id)) status[node.id] = "done";
  }
  const activeMap: Record<string, string> = {
    TRIAGING: "triage-agent",
    INVESTIGATING: "investigator-agent",
    RECALLING_MEMORY: "memory",
    DIAGNOSING: "root-cause-agent",
    PLANNING: "remediation-planner",
    GUARDING: "safety-critic",
    AWAITING_APPROVAL: "hitl-gate",
    EXECUTING: "executor",
    VERIFYING: "verifier",
  };
  const active = activeMap[run.state];
  if (active) status[active] = "active";
  return status;
}
