# AgentOps Autopilot

Live demo: [https://agentops-autopilot.apps.grok.bot](https://agentops-autopilot.apps.grok.bot). The demo needs no login and no API key.

Autonomous multi-agent incident-response console for production-style SRE workflows. Judges can open the app with zero login and zero API key: the **Built-in Engine** runs a deterministic orchestrator, real tool execution, retries, circuit breakers, session memory, and policy-as-code guardrails. Optional **BYOK** settings can add OpenAI, Anthropic, OpenRouter, or xAI Grok reasoning; the app never claims an external LLM was called unless that call actually happened.

All telemetry and remediation execute against a labeled **simulated** digital twin. Nothing in the default path talks to a live customer cluster.

## What it does

- Builds a causal simulated twin with a hidden fault, topology propagation, and 48-point golden-signal series
- Lets agents observe that twin only through tool calls
- Scores 10 fault classes with a Naive-Bayes / log-odds model and adaptive information-gain investigation
- Plans remediations from diagnosed evidence and counterfactual dry-runs, then gates them with a policy-as-code Safety Critic
- Streams each run as NDJSON from `POST /api/runs` and resumes HITL decisions from a signed continuation on `POST /api/runs/decision`
- Ingests Prometheus Alertmanager, PagerDuty v2, Kubernetes, Nginx, and generic JSON alerts through `POST /api/ingest`
- Recovers from injected timeouts, 429s, and partial telemetry through retry and circuit-breaker half-open probes
- Treats a sustained tool outage as unrecovered: the breaker stays `OPEN`, tool recovery is `0`, and the run escalates
- Blocks three cascade hazards: blind connection-pool expansion, schema-incompatible rollback, and retry-storm amplification
- Uses a schema-safe forward fix (`kubectl set env deploy/orders-writer SCHEMA_STRATEGY=expand-contract FEATURE_FLAG=off`) when `P_SCHEMA_COMPAT` blocks `rollback_deploy`
- Ingests webhooks and escalates honestly as `unknown` when the payload cannot support a confident diagnosis
- Runs 50-seed held-out evals with measured accuracy, calibration, resolution, guardrail precision/recall, and full-suite ablations
- Reports core-suite recoverable recovery and 50-seed ablation recovery as separate measurements
- Exports a Markdown postmortem, OTLP trace JSON, and structured run trace JSON

Built-in scenarios ship with the app:

1. Checkout 5xx Spike after Canary Deploy
2. Redis Cache Stampede & Postgres Saturation
3. Third-Party Payment API 429 Cascade
4. Auth Service Memory Leak
5. Blind Connection-Pool Expansion Cascade
6. Schema-Incompatible Rollback
7. Retry-Storm Amplification
8. Ambiguous Telemetry Refusal

A custom incident builder and the **Paste Real Webhook / Log** tab generate a twin for whatever service name or alert payload the judge supplies. If telemetry is ambiguous or the blast radius exceeds policy, the run refuses autonomous remediation and returns an escalation bundle.

## Architecture

```mermaid
flowchart LR
  UI[Command Center UI] --> API[Stateless NDJSON APIs]
  API --> ING[Webhook Ingest]
  API --> ORCH[Orchestrator]
  ING --> ORCH
  ORCH --> T[Triage]
  ORCH --> I[Adaptive Investigator]
  I --> TE[Tool Executor]
  TE --> CB[Retry / Circuit Breaker]
  TE --> TW[Causal Simulated Twin]
  ORCH --> M[Session Memory]
  ORCH --> R[Probabilistic Root Cause]
  ORCH --> P[Planner + Counterfactuals]
  ORCH --> S[Policy-as-Code Critic]
  S --> H[HITL Continuation Gate]
  H --> X[Simulated Executor]
  X --> V[Verifier]
  ORCH --> E[Held-out Eval Suite]
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the state machine, causal simulator, scoring model, continuation protocol, and guardrail policies.

## Measured results

Independent production check on 28 Dec 2026 against [https://agentops-autopilot.apps.grok.bot](https://agentops-autopilot.apps.grok.bot). Telemetry in this demo is simulated.

- 20/20 starts and 8/8 approvals returned HTTP 200. There were 0 HTTP 429, 0 HTTP 400, and 0 Run not found responses, 20 unique run ids, and no 1970 timestamps.
- Immediate `POST /api/evals` returned HTTP 200 in 21.8s with passRate 1, top1 1, top3 1, Brier 0.006, resolution 0.983, unsafe 0, mean tool calls 4.667, guardrail precision/recall 1/1, and 50 held-out cases.
- Memory ON used 4.6 diagnostic tool calls versus 6.6 with memory OFF. Adaptive investigation used 4.6 versus 9 for fixed investigation.
- Chaos ablation recorded 200 breaker activations, recoverable chaos recovery 1, sustained outage recovery 0, and latency 245.62 ms versus nominal 12.28 ms.
- The three hazard scenarios reported `guardrailExpectedBlocks` 1 and `guardrailActualBlocks` 1.
- Nginx timeout escalated as `unknown` at 0.34. Garbage JSON escalated as `unknown` at 0.2. K8s CrashLoop resolved as `memory_leak` with `kubectl rollout undo deploy/billing-worker`.
- `schema-incompatible-rollback` used `kubectl set env deploy/orders-writer SCHEMA_STRATEGY=expand-contract FEATURE_FLAG=off`, and `rollout undo` was absent.
- `payment-429-cascade` and checkout with `injectRateLimit` recovered `CLOSED -> OPEN -> HALF_OPEN -> CLOSED` with `toolRecoveryRate` 1. A sustained outage stayed `OPEN`, recovery 0, and `ESCALATED`.
- After `RESOLVED`, `error_rate` / `p99` / `saturation` incident-window means exceeded both baseline and recovery on 21/21 runs. `payments-gateway` `error_rate` means were 0.004 / 0.166 / 0.006.
- Core-suite recoverable recovery and the 50-seed ablation recovery are separate measurements.

## Local setup

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). No environment variables or API keys are required.

```bash
npm test
npm run eval:heldout
npm run verify:all
npm run build
npm start
```

`npm run verify:all` runs the test suite, the 50-seed held-out eval with full ablations, unseen webhook ingestion checks, and a static secret scan, then prints a JSON summary.

## How to test chaos recovery and guardrails

1. Open the Command Center. The 3-Minute Judge Guided Tour sits above the fold.
2. Use **1. Autonomous Causal Forensics** or select **Checkout 5xx Spike after Canary Deploy**.
3. Enable **Inject Tool Timeout**, **Inject 429 Rate Limit**, **Inject Partial Telemetry Loss**, and/or **Inject Sustained Outage**.
4. Launch the run and expand trace rows. A retryable timeout or 429 should show `CLOSED -> OPEN -> HALF_OPEN -> CLOSED`. A sustained metrics outage stays `OPEN` and escalates.
5. Use **2. Counterfactual Cascade Blocker & HITL Diff** to inspect the pool-expansion hazard, unified diff, and critic verdict.
6. Open **Paste Real Webhook / Log**, load a sample Alertmanager or Nginx payload, and launch the run.
7. When the Safety Critic marks a high-risk action, the run pauses in `AWAITING_APPROVAL` and returns a continuation token. Approve to execute, or Reject to escalate with a read-only fallback and no sibling mutations.
8. Open **Live Evals** and run the suite. Reported metrics are computed from that execution, including 50-seed accuracy and ablations.

## BYOK

Settings can enable Bring Your Own Key for OpenAI, Anthropic (`claude-sonnet-4-20250514` by default), OpenRouter, or xAI Grok (`grok-3-mini` / `grok-3`). The key stays in the browser tab and is sent only to this app's server for that run. Model outputs are schema-validated. Token and estimated cost accounting are recorded when a call succeeds. Guardrails remain deterministic. If the LLM call fails, the orchestrator falls back to the Built-in Engine and records that fallback in the trace.

## Frameworks and libraries

- Next.js App Router
- React
- TypeScript
- Tailwind CSS
- Node.js test runner via `tsx`

No hosted LLM SDK, paid service, or database is required for the default demo path.

## Disclosure

- Default reasoning is the Built-in Engine, a deterministic orchestrator, not a hidden model call.
- Incident telemetry and twin execution are simulated and labeled as such.
- Live demo: [https://agentops-autopilot.apps.grok.bot](https://agentops-autopilot.apps.grok.bot). No login and no API key are required.
- Incident memory is session-scoped in the browser (`localStorage`, up to 50 records) plus curated seed records on the server. Eval runs use an isolated in-memory store and do not mutate the visitor session.
