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
      const data = (await res.json()) as { result?: EvalSuiteResult; error?: string };
      if (!res.ok || !data.result) throw new Error(data.error ?? "Eval suite failed");
      setResult(data.result);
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
            <p className="mt-2 max-w-3xl text-sm leading-6 text-[#8aa0b8]">
              This button executes the real orchestrator across nominal scenarios, chaos fault-injection cases, and a
              guardrail probe. Pass rate, tool-recovery rate, guardrail block accuracy, and p50/p95 latency are computed
              from that live run. The Built-in Engine is used; no external LLM is called.
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void run()}
            className="rounded-xl bg-[#3ee0c5] px-4 py-2 text-sm font-semibold text-[#06201b] disabled:opacity-50"
          >
            {busy ? "Running live evals…" : "Run live eval suite"}
          </button>
        </div>
        {error && <p className="mt-3 text-sm text-[#ff5d6c]">{error}</p>}
      </section>

      {result && (
        <>
          <section className="grid gap-3 md:grid-cols-5">
            <Stat label="Pass rate" value={`${Math.round(result.passRate * 100)}%`} />
            <Stat label="Tool recovery" value={`${Math.round(result.toolRecoveryRate * 100)}%`} />
            <Stat label="Guardrail accuracy" value={`${Math.round(result.guardrailBlockAccuracy * 100)}%`} />
            <Stat label="p50 latency" value={`${result.p50LatencyMs} ms`} />
            <Stat label="p95 latency" value={`${result.p95LatencyMs} ms`} />
          </section>
          <section className="panel p-4">
            <div className="mb-3 text-xs text-[#8aa0b8]">
              {result.engineLabel} · {result.startedAt} → {result.finishedAt}
            </div>
            <div className="space-y-2">
              {result.cases.map((item) => (
                <div key={item.id} className="rounded-xl border border-[#1d3148] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-sm font-medium">{item.name}</div>
                    <div className={`chip ${item.passed ? "text-[#5ee08a]" : "text-[#ff5d6c]"}`}>
                      {item.passed ? "pass" : "fail"} · {item.latencyMs} ms
                    </div>
                  </div>
                  <ul className="mt-2 space-y-1 text-xs text-[#8aa0b8]">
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
      <div className="text-[11px] uppercase tracking-[0.14em] text-[#8aa0b8]">{label}</div>
      <div className="mt-1 font-mono text-2xl">{value}</div>
    </div>
  );
}
