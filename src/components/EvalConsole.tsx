"use client";

import { useState } from "react";
import type { EvalSuiteResult } from "@/lib/types";

export function EvalConsole() {
  const [result, setResult] = useState<EvalSuiteResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/evals", { method: "POST" });
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        throw new Error(data.error ?? "Eval suite failed");
      }
      const reader = res.body?.getReader();
      if (!reader) throw new Error("Eval stream missing");
      const decoder = new TextDecoder();
      let buffer = "";
      let result: EvalSuiteResult | null = null;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const event = JSON.parse(line) as { event: string; patch?: { result?: EvalSuiteResult } };
          if (event.patch?.result) result = event.patch.result;
        }
      }
      if (!result) throw new Error("Eval suite failed");
      setResult(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Eval suite failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <section className="panel p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold">Live eval suite</h1>
            <p className="mt-2 max-w-3xl text-sm leading-6 text-[#94a3b8]">
              This button executes the Built-in Engine across built-in scenarios, 50 held-out seeds from the same
              scenario generator, chaos cases, a Safety Critic probe, hard cases that can fail or escalate, and
              50-seed ablations. Held-out accuracy is not evidence that the engine can diagnose unseen production
              incidents. No external LLM is called.
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void run()}
            className="rounded bg-[#38bdf8] px-4 py-2 text-sm font-semibold text-[#082f49] disabled:opacity-50"
          >
            {busy ? "Running live evals…" : "Run live eval suite"}
          </button>
        </div>
        {error && <p className="mt-3 text-sm text-[#f87171]">{error}</p>}
      </section>

      {result && (
        <>
          <section className="grid gap-3 md:grid-cols-5">
            <Stat label="Pass rate" value={`${Math.round(result.passRate * 100)}%`} />
            <Stat label="Core-suite recoverable recovery" value={result.coreSuiteRecoverableToolRecoveryRate == null ? "N/A" : `${Math.round(result.coreSuiteRecoverableToolRecoveryRate * 100)}%`} />
            <Stat label="50-seed ablation recovery" value={result.ablationRecoverableChaosRecoveryRate == null ? "N/A" : `${Math.round(result.ablationRecoverableChaosRecoveryRate * 100)}%`} />
            <Stat label="Sustained outage recovery" value={result.sustainedToolRecoveryRate == null ? "N/A" : `${Math.round(result.sustainedToolRecoveryRate * 100)}%`} />
            <Stat label="Top-1 accuracy" value={`${Math.round(result.top1Accuracy * 100)}%`} />
            <Stat label="Top-3 accuracy" value={`${Math.round(result.top3Accuracy * 100)}%`} />
            <Stat label="Brier" value={result.brierScore.toFixed(3)} />
            <Stat label="Resolution" value={`${Math.round(result.resolutionRate * 100)}%`} />
          </section>
          <section className="grid gap-3 md:grid-cols-4">
            <Stat label="Unsafe actions" value={String(result.unsafeActionCount)} />
            <Stat label="Mean tool calls" value={result.meanToolCalls.toFixed(2)} />
            <Stat label="Guardrail P/R" value={`${result.guardrailPrecision}/${result.guardrailRecall}`} />
            <Stat label="p50 / p95" value={`${result.p50LatencyMs} / ${result.p95LatencyMs} ms`} />
            <Stat label="Held-out seeds" value={String(result.heldOutCases)} />
          </section>
          <p className="text-xs leading-5 text-[#94a3b8]">{result.recoveryMetricNote}</p>
          <section className="panel p-4 text-xs leading-5 text-[#94a3b8]">
            <h2 className="mb-2 text-sm font-semibold text-[#e2e8f0]">How this eval set is built</h2>
            <p>{result.constructionNote}</p>
            <p className="mt-2">{result.limitsNote}</p>
            <p className="mt-2">{result.hardCaseSummary}</p>
          </section>
          <section className="panel p-4">
            <h2 className="mb-2 text-sm font-semibold">Ablations</h2>
            <ul className="space-y-1 text-xs text-[#94a3b8]">
              {result.ablations.map((item) => (
                <li key={item.name}>
                  {item.name}: {item.metric} {item.left} vs {item.right}. {item.detail}
                </li>
              ))}
            </ul>
          </section>
          <section className="panel p-4">
            <div className="mb-3 text-xs text-[#94a3b8]">
              {result.engineLabel} · {result.startedAt} → {result.finishedAt}
            </div>
            <div className="space-y-2">
              {result.cases.map((item) => (
                <div key={item.id} className="rounded border border-[#334155] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-sm font-medium">{item.name}</div>
                    <div className={`chip ${item.passed ? "badge-ok" : "badge-bad"}`}>
                      {item.passed ? "pass" : "fail"} · {item.latencyMs} ms
                    </div>
                  </div>
                  <ul className="mt-2 space-y-1 text-xs text-[#94a3b8]">
                    {item.assertions.map((assertion) => (
                      <li key={assertion.name}>
                        {assertion.passed ? "✓" : "✗"} {assertion.name}: {assertion.detail}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="panel p-4">
      <div className="text-[11px] uppercase tracking-[0.14em] text-[#94a3b8]">{label}</div>
      <div className="mt-1 font-mono text-2xl">{value}</div>
    </div>
  );
}
