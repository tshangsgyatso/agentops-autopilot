export default function ArchitecturePage() {
  return (
    <div className="space-y-4">
      <section className="panel p-5">
        <h1 className="text-2xl font-semibold">Architecture</h1>
        <p className="mt-2 max-w-3xl text-sm leading-6 text-[#94a3b8]">
          AgentOps Autopilot is a modular multi-agent incident-response console. The default judge path asks Cloudflare
          Workers AI, through a separately deployed proxy, to propose hypotheses and a plan from the collected evidence.
          That model output is schema-validated and shown in the trace, and each step names the engine that produced it.
          A hosted model call happens only after a Cloudflare Turnstile human check. If that check or the model call
          does not succeed, the run falls back to the Built-in Engine and labels that fallback. The Built-in Engine
          remains the eval baseline. The Safety Critic, approval gates, and blocked actions stay authoritative.
          Telemetry is simulated and labeled as such.
        </p>
        <p className="mt-2 max-w-3xl text-sm leading-6 text-[#94a3b8]">
          The full design write-up lives in the repository file <span className="font-mono text-[#e2e8f0]">ARCHITECTURE.md</span>,
          including the causal twin, scoring model, continuation protocol, guardrail policies, and eval limits.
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
            degraded fallback path. Retryable timeouts and 429s can recover through a half-open probe. A sustained tool
            outage stays OPEN, tool recovery is 0, and the run escalates.
          </p>
        </article>
        <article className="panel p-5">
          <h2 className="text-sm font-semibold">Guardrails</h2>
          <p className="mt-2 text-sm leading-6 text-[#94a3b8]">
            The Safety Critic derives risk from action type, target tier, and parameters. Caller-supplied risk can only
            raise that derived risk. Hard invariants cover topology, blast radius, rollback version, scale bounds,
            connection-pool limits, schema-compatible rollback, retry amplification, and a single high-risk action per plan.
            Schema-incompatible rollback is blocked and replaced with a forward fix, not kubectl rollout undo.
          </p>
        </article>
        <article className="panel p-5">
          <h2 className="text-sm font-semibold">Webhook ingest</h2>
          <p className="mt-2 text-sm leading-6 text-[#94a3b8]">
            Simulated Alertmanager, PagerDuty, Kubernetes, Nginx, and generic JSON payloads can be pasted into the command
            center. If the payload cannot support a confident diagnosis, the run escalates as unknown.
          </p>
        </article>
        <article className="panel p-5">
          <h2 className="text-sm font-semibold">Security</h2>
          <p className="mt-2 text-sm leading-6 text-[#94a3b8]">
            Judges open the app with no login. A hosted-model run requires a Cloudflare Turnstile human check before
            the server reserves shared quota or calls the model. A missing or failed check falls back to the Built-in
            Engine and does not reserve quota. Per-visitor and daily caps remain a second layer. A determined human can
            still spend quota at human speed. When a cap is reached, the run continues on the Built-in Engine and says so.
          </p>
        </article>
        <article className="panel p-5">
          <h2 className="text-sm font-semibold">Evals</h2>
          <p className="mt-2 text-sm leading-6 text-[#94a3b8]">
            Live Evals run the held-out suite and 50-seed ablations. Core-suite recoverable recovery and the 50-seed
            ablation recovery are separate measurements. Held-out seeds share the scenario generator with the engine,
            so a high score does not prove open-world diagnosis. Hard-case results are shown in Live Evals, including failures.
          </p>
        </article>
      </section>
    </div>
  );
}
