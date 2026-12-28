export default function ArchitecturePage() {
  return (
    <div className="space-y-4">
      <section className="panel p-5">
        <h1 className="text-2xl font-semibold">Architecture</h1>
        <p className="mt-2 max-w-3xl text-sm leading-6 text-[#94a3b8]">
          AgentOps Autopilot is a modular multi-agent incident-response console. The Built-in Engine runs deterministic
          agents and real tool execution against a simulated production twin. Optional BYOK keys can add LLM reasoning;
          safety decisions stay deterministic either way.
        </p>
      </section>
      <section className="panel p-5">
        <h2 className="text-sm font-semibold">State machine</h2>
        <pre className="mt-3 overflow-auto font-mono text-xs leading-6 text-[#cbd5e1]">{`QUEUED → TRIAGING → INVESTIGATING → RECALLING_MEMORY → DIAGNOSING
→ PLANNING → GUARDING → AWAITING_APPROVAL? → EXECUTING → VERIFYING
→ REPLANNING? → RESOLVED | ESCALATED | FAILED`}</pre>
      </section>
      <section className="grid gap-4 md:grid-cols-2">
        <article className="panel p-5">
          <h2 className="text-sm font-semibold">Tool reliability</h2>
          <p className="mt-2 text-sm leading-6 text-[#94a3b8]">
            Every tool call has a schema, timeout abort, exponential backoff with jitter, a per-tool circuit breaker, and a
            degraded fallback path. Chaos toggles inject timeouts, 429s, partial telemetry, and sustained outages so the
            trace shows breaker transitions live.
          </p>
        </article>
        <article className="panel p-5">
          <h2 className="text-sm font-semibold">Guardrails</h2>
          <p className="mt-2 text-sm leading-6 text-[#94a3b8]">
            The Safety Critic derives risk from action type, target tier, and parameters. Caller-supplied risk can only
            raise that derived risk. Hard invariants cover topology, blast radius, rollback version, scale bounds,
            connection-pool limits, schema-compatible rollback, retry amplification, and a single high-risk action per plan.
          </p>
        </article>
      </section>
    </div>
  );
}
