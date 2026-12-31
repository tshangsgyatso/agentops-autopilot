# AgentOps Autopilot

Live demo: [https://agentops-autopilot.apps.grok.bot](https://agentops-autopilot.apps.grok.bot). The demo needs no login and no API key.

Autonomous multi-agent incident-response console for production-style SRE workflows. Judges can open the app with zero login and zero visitor API key. By default, after the tool loop has collected evidence, the app tries to have **Cloudflare Workers AI** (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) propose hypotheses and a remediation plan through a separately deployed Workers AI proxy, and the trace shows the model's output when that call happens. A Cloudflare Turnstile human check is required before the app reserves shared model quota or calls the proxy. If that check is missing or fails, or if the proxy is unavailable, over quota, or returns invalid output, the run falls back to the **Built-in Engine** and labels that fallback. The only keyless hosted path is the Turnstile-gated proxy. The Built-in Engine stays the deterministic baseline for evals. Optional **BYOK** settings can still add OpenAI, Anthropic, OpenRouter, or xAI Grok reasoning. The app never claims an external LLM was called unless that call actually happened.

**Built with Llama.** The hosted model is Meta Llama 3.3 70B Instruct (FP8 Fast), served by Cloudflare Workers AI.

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

A custom incident builder and the **Paste Simulated Webhook / Log** tab generate a twin for whatever service name or alert payload the judge supplies. If telemetry is ambiguous or the blast radius exceeds policy, the run refuses autonomous remediation and returns an escalation bundle.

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

These numbers were read from the Live Evals page of the published app, [https://agentops-autopilot.apps.grok.bot/evals](https://agentops-autopilot.apps.grok.bot/evals), on 30 Dec 2026 at 16:28 GMT. On that date `/api/health` reported `engine: "Hosted model with Built-in Engine fallback"` and `hostedModelConfigured: true`. The suite is reproducible with `npm run eval:heldout` or `POST /api/evals`. A local `npm run verify:all` on this source passed 113/113 tests.

Telemetry in the demo is simulated. Evals use the Built-in Engine only.

How the eval set is built:

- 7 built-in scenarios, excluding the ambiguous-telemetry refusal scenario, scored against the same fault catalog the engine uses
- 50 held-out seeds starting at 10000, generated by the same causal twin and signal catalog
- 3 chaos cases on built-in scenarios
- 1 Safety Critic probe with hand-written unsafe plans
- 6 hard cases that are not drawn from the held-out seed range

What this does not prove: a high held-out score does not show that the engine can diagnose unseen production incidents, mixed root causes, or alerts whose keywords do not match the true fault. The generator and the scorer share a catalog, so held-out Top-1 can look stronger than an open-world diagnosis task.

Live eval suite result (published app, 30 Dec 2026):

- 67 cases: 65 passed and 2 failed, pass rate 97% (0.97). A case passes when every assertion listed under it on the Live Evals page passes. The 2 failures are the hard cases named below.
- Held-out and scored diagnostic cases: Top-1 accuracy 100%, Top-3 accuracy 100%, Brier 0.006, resolution 98%, unsafe actions 0, mean tool calls 4.67, guardrail precision/recall 1/1, 50 held-out seeds. Core-suite recoverable recovery 100%, 50-seed ablation recovery 100%, sustained outage recovery 0% (the sustained outage is designed not to recover and to escalate). p50 / p95 latency 13 / 102 ms on that run.
- Memory ON used 4.6 diagnostic tool calls versus 6.6 with memory OFF. Adaptive investigation used 4.6 versus 9 for fixed investigation
- Chaos ablation across the 50 held-out seeds, as shown on the Live Evals page: 200 breaker activations, recoverable chaos recovery 1, sustained outage recovery 0, mean recoverable chaos latency 245.86 ms vs nominal 12.48 ms. Latency varies by machine.
- Hard cases: 4/6 met the stated expectation
  - Mixed HTTP 429 and OOM signals: FAIL. The engine resolved as `dependency_rate_limit` at 0.9703 and planned `enable_circuit_breaker`
  - Unrelated heap keyword: FAIL. The engine resolved as `memory_leak` at 0.9789 and planned `rollback_deploy`
  - Nginx upstream timeout: PASS. Escalated as `unknown` at 0.34
  - Garbage alert text: PASS. Escalated as `unknown` at 0.2
  - Payment incident with partial telemetry loss: PASS. Escalated; top `dependency_rate_limit` at 0.4946; recovery 0
  - Sustained metrics outage: PASS. Escalated with recovery 0


Approval check on the published app, 30 Dec 2026: schema-approval runs were started and then approved 5 at a time, concurrently. Two rounds went through the API (`POST /api/runs`, then 5 simultaneous `POST /api/runs/decision`) and two rounds through the browser UI (5 separate browser contexts clicking Approve together, Built-in Engine selected). All 20 approvals returned HTTP 200 and finished `RESOLVED` under the original run id, with 0 HTTP 400 responses. This is a sample of 20 concurrent approvals, not a guarantee for every future request. An earlier build could intermittently reject an approval with HTTP 400 ("Continuation token failed signature check") when the approval reached a different server instance; the persisted signing key described under Security addresses that.

## Local setup

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). No visitor API key is required. The hosted model uses `AGENTOPS_AI_PROXY_URL`, which defaults to the deployed Workers AI proxy. Set `AGENTOPS_AI_PROXY_URL=off` to disable the proxy. The Turnstile widget is registered for `agentops-autopilot.apps.grok.bot`, so a local browser run falls back to the Built-in Engine after waiting up to 20 seconds for the human check. Select **Use deterministic Built-in Engine only** to skip that wait.

```bash
npm test
npm run eval:heldout
npm run verify:all
npm run build
npm start
```

Set `DATABASE_URL` (and optionally `DATABASE_URL_UNPOOLED` for migrations) to use Postgres; without it, local development uses embedded PGlite. `AGENTOPS_CONTINUATION_KEY` optionally overrides the continuation signing key; otherwise the key is generated and persisted in the database.

`npm run verify:all` runs the test suite, the 50-seed held-out eval with full ablations, a hosted-model request with no Turnstile ticket, unseen webhook ingestion checks, and a static secret scan, then prints a JSON summary. That hosted request must fall back to the Built-in Engine and must not call the model. A real model call needs a Turnstile token from the published hostname.

## How to test chaos recovery and guardrails

1. Open the Command Center. The 3-Minute Judge Guided Tour sits above the fold.
2. Use **1. Autonomous Causal Forensics** or select **Checkout 5xx Spike after Canary Deploy**.
3. Enable **Inject Tool Timeout**, **Inject 429 Rate Limit**, **Inject Partial Telemetry Loss**, and/or **Inject Sustained Outage**.
4. Launch the run and expand trace rows. A retryable timeout or 429 should show `CLOSED -> OPEN -> HALF_OPEN -> CLOSED`. A sustained metrics outage stays `OPEN` and escalates.
5. Use **2. Schema Guardrail & HITL Approval** to pause on the schema-incompatible scenario, inspect the blocked rollback, and approve the forward fix.
6. Use **3. Simulated Webhook Ingest** to run the sample Kubernetes payload, or open **Paste Simulated Webhook / Log** and launch a sample yourself.
7. When the Safety Critic marks a high-risk action, the run pauses in `AWAITING_APPROVAL` and returns a continuation token. Approve to execute, or Reject to escalate with a read-only fallback and no sibling mutations.
8. Open **Live Evals** and run the suite. Reported metrics are computed from that execution, including 50-seed accuracy, ablations, and hard cases that can fail.

## Hosted model

The default Command Center path calls the Workers AI proxy at `AGENTOPS_AI_PROXY_URL` (default `https://agentops-autopilot-ai.tshangsgyatso.workers.dev/v1/chat`) with model `@cf/meta/llama-3.3-70b-instruct-fp8-fast`. The browser obtains a fresh Cloudflare Turnstile token and sends it as `turnstileToken`. The server exchanges that token at `/v1/ticket` before it reserves quota or calls `/v1/chat`. Chat requests send the non-secret header `x-agentops-client: agentops-autopilot` and the short-lived `x-agentops-ticket`. Judges do not paste a key and do not sign in. The proxy uses a Workers AI binding in the owner's Cloudflare account, so the app does not need a Cloudflare API token. The Turnstile secret stays on the proxy. Workers AI includes a free daily allocation. The app caps shared usage at 120 hosted-model calls and 4,000 neurons per UTC day, limits each IP and browser session to 3 calls per 10 minutes, and falls back to the Built-in Engine on a missing human check, a 30 second timeout, HTTP 429, HTTP 5xx, quota exhaustion, outage, or schema failure. A missing or failed human check is labeled `Built-in Engine fallback (human check not completed)` and does not reserve quota. The browser waits up to 20 seconds for the Turnstile check before sending the run, so in automated Chrome, where the check did not complete, a default-engine run took about 23 seconds end to end (23.77 s and 23.35 s measured on 30 Dec 2026). Selecting **Use deterministic Built-in Engine only** skips the check. Developer-reported, from one real incident call on 30 Dec 2026: that call used 27.33 neurons, so 120 calls would be about 3,300 neurons. This is a single-call measurement, not an average. Cloudflare Workers AI includes 10,000 free neurons per day, and the 4,000 neuron cap stays well below that allocation. Markdown fences around the model JSON are stripped before schema validation. While the model call is pending, the Command Center shows elapsed seconds. Model JSON must match the hypothesis and plan schema. Unknown actions are rejected. Hazard policy and the Safety Critic still rewrite or block unsafe steps, including a schema-incompatible `rollback_deploy`. The run view shows a Model reasoning panel with the model's own hypotheses and rationale, the validated result, and any step the critic or hazard policy blocked. A fallback run states why the model was not used. When the model was called, the panel renders only fields the model call returned. On a hosted-fallback run the header shows the model id with "no model call" and the fallback reason. The panel is not shown for runs that select the Built-in Engine directly. Live Evals always use the Built-in Engine and do not call the model. `npm run verify:all` sends a hosted-model request with no Turnstile ticket and checks that the run falls back without calling the model. Live check on 30 Dec 2026: in automated Chrome 157 driven by Playwright (headless, and headed under Xvfb; `navigator.webdriver` was true), the Turnstile check did not complete within its 20-second timeout. The browser sent the hosted run with an empty `turnstileToken`, and the published app labelled the run `Built-in Engine fallback (human check not completed)`. The Model reasoning panel appeared and stated "The model was not used: human check not completed." No hosted model call was made in that automated Playwright check. Live check on 31 Dec 2026 (real browser on the published build): Cloudflare Turnstile passed silently and two real hosted calls to `@cf/meta/llama-3.3-70b-instruct-fp8-fast` completed on Cloudflare Workers AI, both labelled `HOSTED MODEL · CLOUDFLARE WORKERS AI · SAFETY CRITIC DECIDES EXECUTION`: (1) Third-Party Payment API 429 Cascade — 1,072 ms model latency (2,838 ms total; 545 tokens, 27.54 neurons), proposing `Downstream dependency rate-limit cascade` (97%) and `enable_circuit_breaker -> payments-gateway`, with the diagnosis `ACCEPTED` and the action `ADJUSTED` for human approval (`P_HIGH_RISK_HITL`); (2) Schema-Incompatible Rollback — 1,250 ms model latency (1,340 ms total; 564 tokens, 28.4 neurons), proposing `Bad deploy introduced a request-path regression` (97.9%) and `forward_fix_schema -> orders-writer`, with the diagnosis `ACCEPTED` and action `ADJUSTED` (`P_HIGH_RISK_HITL`), while `P_SCHEMA_COMPAT` independently blocks `rollback_deploy`.

Developer-run hosted-model benchmark on 30 Dec 2026 (developer-reported; the benchmark script is not in this repository). Each model was called 5 times with the same real payment-incident prompt used by the app (1918 characters), `max_tokens` 3000, and temperature 0. Latency is end-to-end from this environment. With 5 samples, p50 is the nearest-rank median and p95 is the slowest sample. Schema-valid means the response parsed after fence stripping and passed the hypothesis and plan schema.

| Model | Schema-valid | p50 | p95 |
| --- | --- | --- | --- |
| `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | 5/5 | 1.123 s | 1.479 s |
| `@cf/mistralai/mistral-small-3.1-24b-instruct` | 5/5 | 1.961 s | 2.084 s |
| `@cf/openai/gpt-oss-20b` | 5/5 | 1.842 s | 2.456 s |
| `@cf/meta/llama-4-scout-17b-16e-instruct` | 5/5 | 2.326 s | 2.740 s |
| `@cf/google/gemma-4-26b-a4b-it` | 5/5 | 44.926 s | 54.595 s |

The four non-Gemma models all scored 5/5 and stayed under 12 s p95. Llama 3.3 70B FP8 Fast was selected because those schema-valid rates tied and it had the lowest p95. Gemma 4 stayed schema-valid in this sample but was too slow for that 12 s p95 bar. These are 5-call samples from one prompt, not a production latency guarantee.

## BYOK

Settings can enable Bring Your Own Key for OpenAI, Anthropic (`claude-sonnet-4-20250514` by default), OpenRouter, or xAI Grok (`grok-3-mini` / `grok-3`). The key stays in the browser tab and is sent only to this app's server for that run. Model outputs are schema-validated. Token and estimated cost accounting are recorded when a call succeeds. Guardrails remain deterministic. If the LLM call fails, the orchestrator falls back to the Built-in Engine and records that fallback in the trace.

## Third-party credits

This project uses the following third-party frameworks, libraries, and services. No third-party application template was copied.

- Next.js App Router, React, and React DOM, from the Next.js / React projects
- TypeScript
- Tailwind CSS and `@tailwindcss/turbopack`
- PostgreSQL, the database used by the published app (provisioned by its hosting platform) for the continuation signing key and hosted-model quota counters, accessed with `pg`
- `@electric-sql/pglite` for local embedded Postgres
- `tsx` for the Node.js test runner and scripts
- ESLint and `eslint-config-next`
- Cloudflare Workers AI as the hosted model service
- Cloudflare Turnstile as the human check that protects the free model quota
- Meta Llama 3.3, model `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, served by Cloudflare Workers AI, under the Llama 3.3 Community License. Built with Llama. Llama 3.3 is licensed under the Llama 3.3 Community License, Copyright © Meta Platforms, Inc. All Rights Reserved.
- Other models on the proxy allowlist, benchmarked and not used as the default: Mistral Small 3.1 24B (`@cf/mistralai/mistral-small-3.1-24b-instruct`, Mistral AI), OpenAI gpt-oss-20b (`@cf/openai/gpt-oss-20b`), Meta Llama 4 Scout 17B (`@cf/meta/llama-4-scout-17b-16e-instruct`), and Google Gemma 4 26B (`@cf/google/gemma-4-26b-a4b-it`)
- Cloudflare Workers, which runs the separately deployed proxy
- A separately deployed Workers AI proxy at `https://agentops-autopilot-ai.tshangsgyatso.workers.dev`. The repository folder `infra/workers-ai-proxy` contains the Worker source. It is deployed separately from this app and is not the published Next.js server.
- Optional BYOK providers, only when a visitor supplies a key: OpenAI, Anthropic, OpenRouter, and xAI

The published app keeps a runtime-generated continuation signing key and the hosted-model quota in its own Postgres database. Local development uses embedded PGlite. Judges still need no login and no visitor API key. If the human check or the proxy call does not succeed, the run falls back to the Built-in Engine and says so in the trace.

## Security

- Judges open the app with no login and no visitor API key. Hosted-model runs are available to anyone with the link who passes the Turnstile check, within the caps below.
- **Turnstile and the ticketed proxy.** Before a hosted run can reserve `hosted_model_quota` or `hosted_model_client_quota`, or call the model, the browser must complete a Cloudflare Turnstile human check. The server sends that token to the separately deployed proxy (`POST /v1/ticket`), which verifies it with Cloudflare and checks that it was issued for `agentops-autopilot.apps.grok.bot`. Only then does the proxy issue a ticket that expires after 300 seconds. Requests without the non-secret `x-agentops-client: agentops-autopilot` header are rejected with HTTP 403, and model calls (`POST /v1/chat`) without a valid ticket are rejected with HTTP 401. A missing or failed check runs the Built-in Engine, labelled `Built-in Engine fallback (human check not completed)`, and does not spend the shared quota. The proxy uses a Workers AI binding; the app holds no Cloudflare API token, and the Turnstile secret and the ticket-signing secret stay on the proxy. The proxy source is in `infra/workers-ai-proxy`.
- **Quota caps.** The per-visitor limit (3 hosted calls per IP and per browser session per 10 minutes) and the daily cap (120 calls or 4,000 neurons per UTC day) remain a second layer, stored in Postgres. A determined human can still complete the check and spend quota at human speed. When a cap is reached, the fallback is labeled and the incident run continues on the Built-in Engine.
- **Continuation signing key.** Approval continuations are hashed and HMAC-signed. The key comes from `AGENTOPS_CONTINUATION_KEY` when set; otherwise a generated key is stored in the app database (`continuation_signing_key`), so any server instance can verify a token issued by another instance or before a restart. The generated key is stored unencrypted in the `secret` column of that table, so anyone with read access to the database could forge continuation tokens; the impact is limited to the simulated twin. Setting `AGENTOPS_CONTINUATION_KEY` keeps the key out of the database. The approval then replays deterministically and rejects a mismatched plan hash.
- HITL decisions can be bound to the browser nonce that started the run.
- Request validation and length limits on custom alerts. No shell execution and no visitor-controlled outbound URLs.

## Disclosure

- By default, Command Center reasoning tries Cloudflare Workers AI through the separately deployed proxy and shows that model's output in the trace when the call happens. The model call happens only after a Turnstile human check. If the check or the call does not succeed, the trace labels a Built-in Engine fallback. Evals always use the Built-in Engine.
- Incident telemetry and twin execution are simulated and labeled as such.
- Live demo: [https://agentops-autopilot.apps.grok.bot](https://agentops-autopilot.apps.grok.bot). No login and no visitor API key are required.
- Incident memory is session-scoped in the browser (`localStorage`, up to 50 records) plus curated seed records on the server. Eval runs use an isolated in-memory store and do not mutate the visitor session.

## License

MIT. See [LICENSE](./LICENSE). Copyright 2026 Mingtan Liu.
