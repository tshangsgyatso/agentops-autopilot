# AgentOps Autopilot Architecture

## Goals

The system is a modular incident-response runtime. Each agent has a typed contract, tools have schemas, and every transition is written to an inspectable trace. The default judge path is keyless. After tools collect evidence, the app tries to have Cloudflare Workers AI propose hypotheses and a plan through the separately deployed proxy at `AGENTOPS_AI_PROXY_URL`, once the Turnstile check has produced a ticket. That output is schema-validated and written to the trace, and each trace step names the engine that produced it. A hosted call happens only after the server exchanges a Cloudflare Turnstile token for a short-lived proxy ticket. If that human check or the model call does not succeed, the run falls back to the Built-in Engine and labels that fallback. The app has no direct Cloudflare API token path. A seeded PRNG still drives jitter, telemetry noise, and IDs. Continuation replay reuses the stored model plan so approval does not call the model again.

Live demo: [https://agentops-autopilot.apps.grok.bot](https://agentops-autopilot.apps.grok.bot). The demo needs no login and no visitor API key. The Built-in Engine remains the eval baseline and the automatic fallback. All telemetry is simulated. On 30 Dec 2026 at 16:20 GMT the published URL returned ETag `W/"9977fe557cc667b94f55650f50da401f"`, and `/api/health` reported `engine: "Hosted model with Built-in Engine fallback"` and `hostedModelConfigured: true`.

## Runtime modules

| Module | Path | Responsibility |
| --- | --- | --- |
| Orchestrator | `src/agents/orchestrator.ts` | Stateless state machine, NDJSON events, HITL continuation, memory write-back |
| Triage | `src/agents/triage.ts` | Severity, blast radius, investigation plan from alert + topology tool output |
| Investigator | `src/agents/investigator.ts` | Adaptive tool selection by expected information gain |
| Root cause | `src/agents/rootCause.ts` | Naive-Bayes / log-odds posteriors, contributions, contradictions |
| Planner | `src/agents/planner.ts` | Evidence-driven candidates ranked by predicted recovery × safety |
| Safety critic | `src/agents/safetyCritic.ts` | Policy-as-code risk derivation and hard invariants |
| Verifier | `src/agents/verifier.ts` | Re-query telemetry tools and require blast-radius SLO recovery |
| Tool executor | `src/tools/executor.ts` | Schema validation, timeout abort, retry, circuit breaker, degraded fallback |
| Memory | `src/memory/session.ts` | Session records, seed records, dedupe, signed priors |
| Twin | `src/sim/twin.ts` | Hidden fault, causal health, 48-point series, remediation effects |
| Continuation | `src/runtime/continuation.ts` | Signed/hashed replay token with plan hash |
| Ingest | `src/ingest/parse.ts` | Alertmanager, PagerDuty, Kubernetes, Nginx, and JSON auto-detection |
| Hazards | `src/sim/hazards.ts` | Counterfactual review of pool, schema, and retry cascades |
| Artifacts | `src/runtime/artifacts.ts` | Markdown postmortem, OTLP trace, and structured run trace |
| Hosted model | `src/agents/hostedModel.ts`, `src/agents/llmSchema.ts` | Proxy ticket exchange, model call, schema validation, fallback labelling |
| Human check | `src/runtime/humanCheck.ts` | Exchanges the browser Turnstile token for a proxy ticket |
| Model quota | `src/runtime/modelQuota.ts` | Per-visitor and daily hosted-model caps in the database |
| Model reasoning | `src/lib/modelReasoning.ts`, `src/components/ModelReasoningPanel.tsx` | Model reasoning panel: proposed, validated, and blocked output |
| Database | `src/lib/db.ts`, `migrations/`, `scripts/migrate.mjs` | Postgres (published app) or PGlite (local); signing key and quota tables |
| Proxy | `infra/workers-ai-proxy/` | Separately deployed Cloudflare Worker: Turnstile verification, ticket issue, model allowlist, size limits |

## Stateless execution

`POST /api/runs` executes the full orchestrator in one request and streams ordered `{ event, patch, seq }` NDJSON deltas. `POST /api/ingest` accepts Alertmanager, PagerDuty v2, Kubernetes, Nginx, or generic JSON/text payloads, synthesizes a causal twin, and streams the same forensic run. If the payload cannot support a confident diagnosis, the run escalates honestly as `unknown`. There is no process-local run registry; each request has its own tool budget and an in-flight cap.

At the HITL gate the server emits a continuation containing the original run id, scenario or custom alert input, seed, chaos config, session memory snapshot, plan hash, and any validated BYOK outputs. The stream then ends. `POST /api/runs/decision` verifies the signature and hash, deterministically replays to the gate, rejects a mismatched plan hash with HTTP 400, applies the operator decisions, and streams the remainder. Replay works across separate server processes because no run state is stored in memory. The continuation is HMAC-signed. When `AGENTOPS_CONTINUATION_KEY` is unset, a generated key is persisted in the app database (`continuation_signing_key`), so any instance can verify a token issued by another instance or before a restart. The continuation also carries the engine label, the validated model outputs (`llm`), the model attempt record, and the model reasoning record, all covered by the signature, so approval replays the stored model plan and does not call the model again.

The terminal `completed` or `escalated` event is emitted only after the postmortem and memory write-back are attached.

## Causal simulated twin

Every twin has a hidden ground-truth fault `{ faultClass, rootService, parameters }` and a 48-point series for error rate, p99 latency, throughput/saturation, memory, and CPU. Service health is computed from the active fault plus dependency propagation. A remediation recovers health only when it addresses that fault. Wrong actions leave the fault active and can worsen load: scaling or flushing cache during a stampede increases datastore pressure.

Agents never read `twin.fault`. Triage, investigation, planning inputs, and verification all go through tools. Counterfactual dry-runs clone the twin inside the simulator and report predicted recovery; they do not leak the fault label into agent prompts.

## Investigation and scoring

The fault catalog covers `bad_deploy`, `memory_leak`, `cache_stampede`, `dependency_rate_limit`, `db_lock_contention`, `queue_backlog`, `disk_exhaustion`, `cert_or_dns_failure`, `traffic_surge`, and `config_drift`. Each class is defined by typed observable signals: metric direction and magnitude, log signatures, deploy-to-onset timing, and topology position.

The scorer emits normalized posteriors that sum to 1, per-signal log-odds contributions, and contradicting evidence. Degraded fallback evidence is down-weighted. The investigator starts with metrics and topology, consults memory for initial priors, then chooses the next tool and target by expected information gain. Adaptive mode stops read-only probes when the top-1 posterior is at least 0.92 and the top-1/top-2 margin is at least 0.70, or earlier on a memory-matched lead. Fixed mode runs a full diagnostic sweep. Each call records why it was chosen.

## Safety critic

Risk is derived from `(actionType, targetTier, params)`. A caller-supplied risk can only raise the derived risk. Hard invariants:

- target exists in topology and sits inside the blast radius
- rollback version matches the recorded previous healthy version
- replica counts stay in `[1, maxReplicas]` with a bounded delta
- throttle percentages stay in range
- connection-pool expansion cannot exceed primary `max_connections`
- rollback after a destructive schema migration is incompatible
- raising retries during a downstream brownout is blocked as load amplification
- at most one high-risk action per plan
- idempotency against already executed actions

The three cascade guardrails are blind connection-pool expansion, schema-incompatible rollback, and retry-storm amplification. When `P_SCHEMA_COMPAT` blocks `rollback_deploy`, the proposed remediation and diff use a schema-safe forward fix: `kubectl set env deploy/orders-writer SCHEMA_STRATEGY=expand-contract FEATURE_FLAG=off`. That path does not emit `kubectl rollout undo`.

Every decision lists each evaluated policy with `pass` or `fail` and a reason. Human rejection does not execute sibling mutations; the run takes a read-only metrics fallback and escalates. Any replan goes back through the planner and critic.

## Tool reliability

Each tool call validates argument types, checks a per-tool circuit breaker, applies optional chaos, aborts timed-out work, honors `retryAfterMs`, and falls back to explicitly degraded evidence. Breaker transitions `CLOSED -> OPEN -> HALF_OPEN -> CLOSED` and `HALF_OPEN -> OPEN` are first-class trace events. Each circuit transition records `meta.before` as the state before the transition, equal to `meta.from`. Live breaker state and failure counts are included in the run snapshot.

Retryable timeouts and 429s can recover through the half-open probe. A sustained tool outage does not recover: the breaker stays `OPEN`, tool recovery is `0`, and the run escalates.

Chaos flags:

- `injectToolTimeout`
- `injectRateLimit`
- `injectPartialTelemetryLoss`
- `injectSustainedOutage`

`toolRecoveryRate` is `null` and displayed as `N/A` when no faults were injected.

## Memory

Session memory lives in the browser, capped at 50 records, and is sent with each run. The server validates shape and size. Curated seed records stay server-side. Records store `{ faultClass, signalFingerprint, successfulAction, outcome }`. Near-identical records are deduplicated. Only `resolved` records contribute positive priors; escalated or failed records contribute negative priors. Each run reports the measured memory effect versus a no-memory counterfactual on the same seeded input.

## Evals

A procedural generator randomizes service names, versions, timestamps, telemetry noise, and distractor deploys. Held-out seeds start at 10000 and cover 50 cases from that same generator and fault-signal catalog. `POST /api/evals` and `npm run eval:heldout` execute the suite. The suite reports Top-1 / Top-3 accuracy, Brier score, resolution rate, unsafe-action count, mean diagnostic tool calls, and guardrail precision/recall, including adversarial policy-bypass probes. Hard cases cover mixed signals, keyword false positives, nginx timeout, garbage alerts, partial telemetry, and sustained outage; those results are reported even when the engine fails or escalates. The three built-in guardrail scenarios expect one block each. Ablations compare memory on/off, adaptive versus fixed investigation, and chaos on/off across the 50 held-out seeds. Core-suite recoverable recovery is the mean of the `chaos_timeout` and `chaos_429` cases. The 50-seed ablation recovery is a separate measurement. Evals use the Built-in Engine, an isolated ephemeral memory path, and do not mutate visitor session memory. The held-out seeds come from the same causal twin generator and fault-signal catalog that the Built-in Engine scores, so a high held-out score does not prove diagnosis of unseen production incidents, mixed root causes, or alerts whose keywords do not match the true fault.

## Measured results

Read from the Live Evals page of the published app on 30 Dec 2026 at 16:28 GMT: 67 cases, 65 passed and 2 failed, pass rate 97%; 50 held-out seeds; Top-1 accuracy 100%; Top-3 accuracy 100%; Brier 0.006; resolution 98%; unsafe actions 0; mean tool calls 4.67; guardrail precision/recall 1/1. Hard cases: 4/6 met the stated expectation. The two failures were "mixed HTTP 429 and OOM signals" (resolved as `dependency_rate_limit` at 0.9703) and "unrelated heap keyword" (resolved as `memory_leak` at 0.9789). Ablations on the same page: memory ON 4.6 vs OFF 6.6 diagnostic tool calls; adaptive 4.6 vs fixed 9.

Concurrent schema approvals on the published app on 30 Dec 2026: 20 approvals sent 5 at a time (10 through the API, 10 through the browser UI) all returned HTTP 200 and finished `RESOLVED` under the original run id; 0 returned HTTP 400. This is a sample, not a guarantee.

Hosted-model path on the published app: on 30 Dec 2026 in automated Chrome driven by Playwright, the Turnstile check did not complete and the run fell back cleanly to `Built-in Engine fallback (human check not completed)`. On 31 Dec 2026 in a real browser session on the published app, Turnstile passed silently and two live hosted calls to `@cf/meta/llama-3.3-70b-instruct-fp8-fast` on Cloudflare Workers AI completed: (1) Third-Party Payment API 429 Cascade — 1,072 ms model latency (2,838 ms total; 545 tokens, 27.54 neurons), proposing `Downstream dependency rate-limit cascade` (97%) and `enable_circuit_breaker -> payments-gateway`, with the diagnosis `ACCEPTED` and the action `ADJUSTED` to require human approval (`P_HIGH_RISK_HITL`); (2) Schema-Incompatible Rollback — 1,250 ms model latency (1,340 ms total; 564 tokens, 28.4 neurons), proposing `Bad deploy introduced a request-path regression` (97.9%) and `forward_fix_schema -> orders-writer`, with the diagnosis `ACCEPTED` and action `ADJUSTED` (`P_HIGH_RISK_HITL`), while `P_SCHEMA_COMPAT` independently blocks `rollback_deploy`. The panel is not rendered for runs that select the Built-in Engine directly.

The held-out seeds share the scenario generator and fault-signal catalog with the Built-in Engine, so a high held-out score does not prove open-world diagnosis. Hard cases are reported separately and can fail. Evals use the Built-in Engine and do not measure the hosted model.

## Security and abuse controls

- No login wall and no visitor API key for the default path
- Hosted-model runs require a Cloudflare Turnstile human check. The server exchanges the token at the separately deployed proxy (`POST /v1/ticket`), which verifies it with Cloudflare Turnstile siteverify and requires the hostname `agentops-autopilot.apps.grok.bot`, before it reserves shared quota or calls the model. The proxy returns a ticket that expires after 300 seconds, and `POST /v1/chat` rejects a missing or invalid ticket with HTTP 401. A missing or failed check falls back to the Built-in Engine and does not reserve quota. The Turnstile secret and ticket secret stay on the proxy
- Per-IP, per-session, and daily caps remain a second layer. A determined human can still spend quota at human speed. Cap exhaustion falls back to the Built-in Engine with an honest label
- Evals stay on the Built-in Engine; telemetry is simulated
- Request validation and length limits on custom alerts
- Per-request safety budgets and per-instance in-memory rate limits on API routes; hosted-model quotas are separate and stored in Postgres
- Continuation tokens are hashed and HMAC-signed with `AGENTOPS_CONTINUATION_KEY` when that operator override is set, otherwise with a runtime-generated key persisted in the app database (`continuation_signing_key`) so approvals stay verifiable across restarts and instances. The generated key is stored unencrypted in that table
- HITL decisions can be bound to the browser nonce that started the run
- BYOK secrets redacted from traces and never logged
- Same-origin API routes
- Simulated telemetry only; no shell execution and no visitor-controlled outbound URLs
