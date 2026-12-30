# AgentOps Autopilot

This repository is a Next.js App Router incident-response console. The default judge path tries Cloudflare Workers AI, through the separately deployed proxy, and shows the model output in the trace when the call happens. A failed model call falls back to the deterministic Built-in Engine, and each trace step names the engine that produced it. Evals stay on the Built-in Engine. Telemetry is simulated and must stay labeled as simulated.

## Working rules

- Do not fabricate metrics. Eval and demo numbers must come from an actual run.
- Keep the keyless hosted-model path as the Command Center default, with the Built-in Engine as the eval baseline and automatic fallback. The default provider is the Turnstile-gated Workers AI proxy configured by `AGENTOPS_AI_PROXY_URL`. Optional BYOK keys stay in the browser tab. Never commit or print Turnstile or ticket secrets.
- Schema-incompatible rollback must propose the forward fix `kubectl set env deploy/orders-writer SCHEMA_STRATEGY=expand-contract FEATURE_FLAG=off`. Do not recommend `kubectl rollout undo` for that scenario.
- Retryable timeouts and 429s may recover through the circuit breaker. A sustained tool outage stays OPEN, tool recovery is 0, and the run escalates.
- Continuation replay must keep the original run id.

## Commands

```bash
npm test
npm run lint
npm run typecheck
npm run verify:all
npm run build
```

## Layout

- `src/agents/` orchestrator, triage, investigator, planner, critic, verifier
- `src/sim/` causal twin, hazards, scenario generator
- `src/tools/` executor and circuit breaker
- `src/components/` command center UI
- `ARCHITECTURE.md` full design notes
