# AgentOps Autopilot Architecture

## Goals

The system is a modular incident-response runtime. Each agent has a typed contract, tools have schemas, and every transition is written to an inspectable trace. The default path is keyless and deterministic: a seeded PRNG drives jitter, telemetry noise, and IDs so a continuation replay on another process produces the same plan.

Live demo: [https://agentops-autopilot.apps.grok.bot](https://agentops-autopilot.apps.grok.bot). The demo needs no login and no API key. The default engine is deterministic, and all telemetry is simulated.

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

## Stateless execution

`POST /api/runs` executes the full orchestrator in one request and streams ordered `{ event, patch, seq }` NDJSON deltas. `POST /api/ingest` accepts Alertmanager, PagerDuty v2, Kubernetes, Nginx, or generic JSON/text payloads, synthesizes a causal twin, and streams the same forensic run. If the payload cannot support a confident diagnosis, the run escalates honestly as `unknown`. There is no process-local run registry; each request has its own tool budget and an in-flight cap.

At the HITL gate the server emits a continuation containing scenario or custom alert input, seed, chaos config, session memory snapshot, plan hash, and any validated BYOK outputs. The stream then ends. `POST /api/runs/decision` verifies the signature and hash, deterministically replays to the gate, rejects a mismatched plan hash with HTTP 400, applies the operator decisions, and streams the remainder. Replay works across separate server processes because no run state is stored in memory.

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

The three cascade guardrails are blind connection-pool expansion, schema-incompatible rollback, and retry-storm amplification. When `P_SCHEMA_COMPAT` blocks `rollback_deploy`, the proposed remediation and diff use a schema-safe forward fix: `kubectl set env deploy/orders-writer SCHEMA_STRATEGY=expand-contract FEATURE_FLAG=off`. That path does not emit `kubectl rollout undo`.
- at most one high-risk action per plan
- idempotency against already executed actions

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

A procedural generator randomizes service names, versions, timestamps, telemetry noise, and distractor deploys. Held-out seeds start at 10000 and cover 50 unseen cases. `POST /api/evals` and `npm run eval:heldout` execute the full 50-seed suite. The suite reports Top-1 / Top-3 accuracy, Brier score, resolution rate, unsafe-action count, mean diagnostic tool calls, and guardrail precision/recall, including adversarial policy-bypass probes. The three built-in guardrail scenarios expect one block each. Ablations compare memory on/off, adaptive versus fixed investigation, and chaos on/off across those same 50 seeds. Core-suite recoverable recovery is the mean of the `chaos_timeout` and `chaos_429` cases. The 50-seed ablation recovery is a separate measurement across randomized held-out seeds. Evals use an isolated ephemeral memory path and do not mutate visitor session memory.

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

## Security and abuse controls

- No login wall and no required secrets for the default path
- Default engine is deterministic; telemetry is simulated
- Request validation and length limits on custom alerts
- Per-request safety budgets and in-memory rate limits
- Continuation tokens are hashed and HMAC-signed with a runtime key from `AGENTOPS_CONTINUATION_KEY` or a generated process key
- HITL decisions can be bound to the browser nonce that started the run
- BYOK secrets redacted from traces and never logged
- Same-origin API routes
- Simulated telemetry only; no shell execution and no visitor-controlled outbound URLs
