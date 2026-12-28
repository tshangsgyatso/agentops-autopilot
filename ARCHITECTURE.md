# AgentOps Autopilot Architecture

AgentOps Autopilot is a modular incident-response runtime, not a single prompt wrapper. Each agent has a typed input/output contract, tools validate their arguments against schemas, safety decisions are made by an explicit policy engine, and every state transition and tool attempt is written to an inspectable trace that streams to the browser.

## Design goals

1. **Inspectability.** Every agent start/end, tool attempt, retry, guardrail verdict, approval, execution, and verification is a trace event with inputs, outputs, and latency.
2. **Fault tolerance of the responder.** The investigation tools are treated as unreliable dependencies: timeouts, retries with backoff and jitter, circuit breakers, and fallbacks.
3. **Safe autonomy.** Deterministic policies decide what may run automatically, what needs a human, and what is blocked outright. LLM output, when enabled, cannot bypass these policies.
4. **Measurability.** A live eval suite drives the same orchestrator used by the UI and computes metrics from real executions.
5. **Zero-setup judging.** No login, no API keys, no external services required.

## System diagram

```mermaid
flowchart TB
  subgraph Browser
    CC[Command Center]
    EC[Eval Console]
  end

  subgraph Server["Next.js server (route handlers)"]
    RUNS[POST /api/runs]
    STREAM[GET /api/runs/:id/stream<br/>Server-Sent Events]
    DEC[POST /api/runs/:id/decision]
    EVALS[POST /api/evals]
    REG[Run Registry<br/>globalThis map · listeners · approval resolvers<br/>concurrency cap 6 · keeps ≤ 40 runs]
    RL[Rate limiter<br/>runs 30 / 10 min · evals 6 / 10 min per client]
  end

  subgraph Runtime["Orchestrator runtime"]
    ORCH[Orchestrator state machine]
    TRI[Triage Agent]
    INV[Investigator Agent]
    RC[Root-Cause Agent]
    PLAN[Remediation Planner]
    SC[Safety Critic]
    HITL{HITL approval gate}
    EXE[Idempotent Executor]
    VER[Verifier]
    PM[Postmortem builder]
  end

  subgraph Tools["Tool layer"]
    TX[Tool Executor]
    SCH[Argument schemas]
    CBR[Per-tool circuit breakers]
    FB[Fallback evidence]
    CH[Chaos injector]
    IMPL[query_logs · query_metrics · get_recent_deploys<br/>inspect_service_topology · search_incident_memory]
  end

  TWIN[(Simulated Production Twin)]
  MEM[(Incident Memory)]
  BYOK[BYOK LLM gateway<br/>fixed OpenAI / Anthropic endpoints]

  CC --> RUNS --> RL --> REG --> ORCH
  REG --> STREAM --> CC
  CC --> DEC --> REG
  EC --> EVALS --> ORCH
  ORCH --> TRI --> INV --> TX
  TX --> SCH --> CBR --> CH --> IMPL
  IMPL --> TWIN
  IMPL --> MEM
  TX -. retries exhausted or circuit open .-> FB
  INV --> RC --> PLAN --> SC
  PLAN -. optional .-> BYOK
  SC -->|allow| EXE
  SC -->|require_approval| HITL
  HITL -->|approve| EXE
  HITL -->|reject or timeout| ESC[ESCALATED]
  SC -->|block| EXE
  EXE --> TWIN
  EXE --> VER
  VER -->|SLO missed| RP[One bounded replan: scale_service] --> VER
  VER --> PM --> MEM
```

## Runtime modules

| Module | Path | Responsibility |
| --- | --- | --- |
| Orchestrator | `src/agents/orchestrator.ts` | State machine, tracing, HITL pause and timeout, bounded replan, postmortem, memory writeback |
| Triage | `src/agents/triage.ts` | Severity score, blast radius, customer impact, investigation plan |
| Investigator | `src/agents/investigator.ts` | Executes the investigation plan, extracts evidence, requests complementary evidence on partial or failed results |
| Root cause | `src/agents/rootCause.ts` | Ranks hypotheses by keyword evidence, memory boosts, and contradictions; cites evidence ids |
| Planner | `src/agents/remediation.ts` | Maps the top hypothesis to concrete actions with risk levels and inverse actions |
| Safety critic | `src/agents/safetyCritic.ts` | Policy evaluation: `allow`, `require_approval`, or `block` per step |
| Executor | `src/agents/remediator.ts` | Idempotent mutations against the twin |
| Verifier | `src/agents/verifier.ts` | Post-action golden-signal checks against SLO thresholds |
| Tool executor | `src/tools/executor.ts` | Schema validation, timeout, retry, backoff with jitter, circuit breaker, fallback |
| Circuit breaker | `src/tools/circuitBreaker.ts` | Per-tool `CLOSED` / `OPEN` / `HALF_OPEN` state |
| Chaos injector | `src/chaos/injector.ts` | Deterministic fault injection for demos and evals |
| Memory | `src/memory/store.ts`, `src/memory/seed.ts` | Seeded historical incidents, similarity search, writeback |
| Twin | `src/scenarios/*` | Simulated production telemetry, deploys, topology, and health |
| Run registry | `src/runtime/runs.ts` | Live runs, SSE listeners, approval promises, concurrency cap, pruning |
| Eval suite | `src/evals/suite.ts` | Runs the orchestrator across nominal, chaos, and guardrail cases |
| BYOK gateway | `src/agents/llm.ts` | Optional OpenAI / Anthropic structured reasoning with fallback |

## Agents

### 1. Triage Agent

Computes a severity score from error rate, p99 latency, saturation, and service tier:

`score = clamp(errorRate × 3 + latencyBump + saturation × 0.15 + tierBoost, 0, 1.4)`

`SEV-1` if `score ≥ 0.72` or (error rate ≥ 10% on a tier-0 service); `SEV-2` if `score ≥ 0.38`; otherwise `SEV-3`. Blast radius is the union of the alerting service, its dependencies, services that depend on it, and any unhealthy services. Triage also emits the investigation plan: `query_metrics`, `query_logs`, `get_recent_deploys`, `inspect_service_topology`, `search_incident_memory`.

### 2. Investigator Agent

Runs each plan step through the Tool Executor and converts outputs into weighted evidence items (error logs, breached metrics, deploy events, topology, memory hits). If a logs or metrics call returns partial telemetry or fails, the investigator issues a complementary call to the other signal, unless that complement already succeeded. Memory hits returned by `search_incident_memory` become the run's recalled incidents.

### 3. Root-Cause Agent

Scores a catalog of candidate causes (`bad_canary_deploy`, `cache_stampede`, `dependency_rate_limit`, `memory_leak_deploy`, `unknown_regression`) by keyword matches in the evidence corpus, adds a boost from similar memory hits, and subtracts for contradicting evidence. Each hypothesis carries `evidenceIds` and `contradictingEvidenceIds` so the UI can show why it was ranked.

### 4. Remediation Planner

Maps the top hypothesis to actions drawn from a fixed allowlist: `rollback_deploy`, `scale_service`, `enable_circuit_breaker`, `flush_cache`, `throttle_client`. Each step has a risk level (`low`, `medium`, `high`), a rationale, and reversibility metadata.

### 5. Safety Critic

Evaluates every planned step against the policy table below and returns `allow`, `require_approval`, or `block`, with the ids of the policies that fired and a human-readable reason.

Supporting stages that are not separate reasoning agents: the **Executor** applies approved steps idempotently, the **Verifier** checks recovery, and the **postmortem builder** writes a Markdown summary.

## State machine and orchestration

```mermaid
stateDiagram-v2
  [*] --> QUEUED
  QUEUED --> TRIAGING
  TRIAGING --> INVESTIGATING
  INVESTIGATING --> RECALLING_MEMORY
  RECALLING_MEMORY --> DIAGNOSING
  DIAGNOSING --> PLANNING
  PLANNING --> GUARDING
  GUARDING --> AWAITING_APPROVAL: a step requires approval
  GUARDING --> EXECUTING: no approval needed
  AWAITING_APPROVAL --> EXECUTING: approve
  AWAITING_APPROVAL --> EXECUTING: reject or timeout (gated steps skipped)
  EXECUTING --> VERIFYING
  VERIFYING --> REPLANNING: SLO missed and nothing rejected
  REPLANNING --> VERIFYING
  VERIFYING --> RESOLVED: recovered
  VERIFYING --> ESCALATED: not recovered, or gated step rejected/timed out
  RESOLVED --> [*]
  ESCALATED --> [*]
  TRIAGING --> FAILED: unhandled error
  FAILED --> [*]
```

Orchestration details:

- **Snapshots and streaming.** The orchestrator emits a cloned snapshot on every trace event. The run registry stores it and fans it out to SSE subscribers on `/api/runs/:id/stream`. The stream sends a `done` event and closes when the run reaches `RESOLVED`, `ESCALATED`, or `FAILED`.
- **Starting a run.** `POST /api/runs` returns as soon as the first snapshot exists, so the UI can attach to the stream immediately while the run continues in the background.
- **HITL pause.** When steps need approval, the orchestrator enters `AWAITING_APPROVAL` and awaits a promise held by the run registry. `POST /api/runs/:id/decision` resolves it. Any pending step without an explicit decision is treated as `reject`. The approval window is 10 minutes (`approvalTimeoutMs`); expiry records `timeout` and the gated action is not executed.
- **Eval mode.** With `autoApproveForEval`, the gate is recorded and then approved by `eval-harness`, so latency and recovery can be measured end to end.
- **Execution filter.** A step executes only if it is not blocked and either allowed, or required approval and was approved.
- **Bounded replan.** If verification fails, at least one action executed, and no gated step was rejected, the orchestrator attempts exactly one `scale_service` step (current replicas + 2, capped at 24). It passes through the Safety Critic and executes only if allowed.
- **Terminal states.** A rejected or timed-out gated action ends in `ESCALATED`. Otherwise the run is `RESOLVED` if the primary service is back inside SLO, else `ESCALATED`. Unexpected exceptions end in `FAILED` with the error recorded.
- **Writeback.** Every settled run is converted into a memory record with outcome `resolved` or `escalated`.

## Tool execution, retry, and circuit breaking

```mermaid
flowchart TD
  A[Tool call] --> B{Args valid?}
  B -- no --> Z[Return validation failure]
  B -- yes --> C{Circuit OPEN?}
  C -- yes --> F[Fallback evidence]
  C -- no --> D[Attempt n: chaos injection + tool, bounded by tool timeout]
  D -- success --> S[Record success: circuit CLOSED<br/>mark recovered if earlier attempts failed]
  D -- failure --> E[Record failure on breaker]
  E --> G{Breaker OPEN?}
  G -- yes --> F
  G -- no --> H{Attempts left?}
  H -- yes --> W[Sleep backoffBase × 2^n-1 + jitter] --> D
  H -- no --> F
  F --> R[Return degraded result, flagged partial]
```

Each tool call:

1. Validates arguments against a structured schema (`src/tools/schemas.ts`).
2. Checks a per-tool circuit breaker. If `OPEN`, it skips the call and goes straight to fallback.
3. Applies optional chaos inside the timed attempt: timeout hang, HTTP 429, or partial telemetry.
4. Enforces a timeout around the whole attempt (`toolTimeoutMs`).
5. On failure, records the failure on the breaker and, if attempts remain and the breaker is not open, waits `backoffBaseMs × 2^(attempt−1)` plus random jitter in `[0, backoffBaseMs)`.
6. Trips the circuit after repeated failures, or immediately on a failure in `HALF_OPEN`.
7. Falls back to degraded evidence when retries are exhausted or the circuit is open: `query_logs` falls back to metrics, `query_metrics` falls back to recent error logs, and other tools are re-read in partial mode. Fallback results are flagged `partial`.

Default demo timing (so judges can watch recovery live):

| Parameter | Demo | Fast (tests) |
| --- | --- | --- |
| `toolTimeoutMs` | 700 ms | 40 ms |
| `hangMs` (injected hang) | 1400 ms | 90 ms |
| `backoffBaseMs` | 90 ms | 8 ms |
| `maxAttempts` | 3 | 3 |
| `circuitOpenMs` | 1200 ms | — |
| `approvalTimeoutMs` | 10 min | 5 s |
| Circuit failure threshold | 3 | 3 |

Circuit breaker transitions: `CLOSED` → `OPEN` after 3 recorded failures; `OPEN` → `HALF_OPEN` once `circuitOpenMs` has elapsed; a success closes the breaker and resets the failure count; a failure in `HALF_OPEN` reopens it. Breakers are scoped to one run's Tool Executor, one per tool name.

Chaos flags (`src/chaos/injector.ts`):

- `injectToolTimeout`: attempt 1 hangs for `hangMs`, which exceeds `toolTimeoutMs`, so the attempt fails with `TIMEOUT`.
- `injectRateLimit`: attempts 1 and 2 fail with HTTP 429 from the telemetry gateway.
- `injectPartialTelemetryLoss`: `query_logs` and `query_metrics` return a truncated slice (about one third of the items), and the investigator requests complementary evidence.

Observed behavior with all three flags on the checkout scenario (production server, demo timing): each of the 6 tool calls failed attempt 1 with `TIMEOUT` and attempt 2 with `RATE_LIMIT`, then succeeded on attempt 3. Because success on attempt 3 resets the breaker, the circuit stayed `CLOSED` and no fallback was needed; the run recorded tool-recovery rate 1 and resolved after approval. Circuit opening and fallback are exercised when a tool accumulates 3 failures; the breaker transition is covered by a unit test.

## Safety Critic and HITL gate

| Policy | Behavior |
| --- | --- |
| `P0_DENYLIST` | Blocks destructive actions: `drop_database`, `delete_cluster`, `disable_auth`, `wipe_disk`, `shutdown_region` |
| `P1_UNKNOWN_ACTION` | Blocks actions outside the remediation allowlist |
| `P2_ROLLBACK_REQUIRES_DEPLOY_EVIDENCE` | Blocks a rollback when no deploy is recorded for the target service |
| `P3_SCALE_CAP` / `P3_SCALE_DELTA` | Blocks replica counts above the service maximum or increases larger than 6 replicas |
| `P4_FLUSH_DURING_STAMPEDE` | Cache flush during a stampede requires approval |
| `P5_HIGH_RISK_HITL` | High-risk actions (for example `rollback_deploy`) require approval |
| `P6_SEV3_MEDIUM_HITL` | Medium-risk mutations on SEV-3 incidents require approval |
| `P7_LOW_CONFIDENCE_HITL` | Mutating actions require approval when top-hypothesis confidence is below 0.45 |
| `P8_SINGLE_HIGH_RISK` | Recorded when a plan contains more than one high-risk step |
| `P9_ALLOW_AFTER_POLICY_PASS` | Action passed denylist, blast-radius, evidence, and risk checks |

HITL flow:

1. The Safety Critic marks steps `require_approval`; they become `pendingApprovals`.
2. The run enters `AWAITING_APPROVAL`. The UI shows the pending actions with **Approve** and **Reject**.
3. The decision is posted to `/api/runs/:id/decision` and stored as an `ApprovalRecord` with `stepId`, `decision`, `actor` (`operator`), optional note, and timestamp, and is appended to the trace.
4. Approved steps execute; rejected or timed-out steps are skipped and the incident is escalated to a human.

Verified through the HTTP API: approving the checkout rollback led to `RESOLVED`; rejecting it led to `ESCALATED` with verification reporting the service still outside SLO, and no rollback execution.

## Incident Memory

```ts
{
  id: string
  title: string
  service: string
  severity: "SEV-1" | "SEV-2" | "SEV-3"
  symptoms: string[]
  rootCause: string
  rootCauseId: string
  remediation: string
  outcome: "resolved" | "escalated" | "mitigated"
  resolvedAt: string
  tags: string[]
}
```

- Seeded with 6 historical incidents (checkout canary, Redis stampede, payment 429 storm, auth heap leak, search indexer lag, inventory lock contention).
- Search tokenizes service, title, symptoms, root cause, and tags, scores candidates with Jaccard similarity, adds 0.18 for a service match, keeps hits at or above 0.12, and returns the top 3.
- Completed runs are written back, and the store is capped at 200 records.
- The store lives on `globalThis` so it survives module reloads within a process. It is process-local by design for the zero-setup demo.

## Simulated production twin and scenarios

Each scenario builds a twin containing the alert payload, service health (error rate, p99 latency, saturation), recent deploys, topology with tiers and replica limits, logs, and metrics. Remediation mutates twin health; the verifier then checks the primary service's error rate (≤ 3%) and p99 latency (≤ 900 ms).

Custom alerts are classified into the closest incident family by keywords (redis/cache, 429/payment, memory/auth, canary/checkout, or generic). The judge's title, service, and summary override the base twin, and the telemetry is labeled as simulated.

## Execution, verification, and idempotency

The executor keys each mutation by `runId:action:target:params`. A repeated key returns "Idempotent replay skipped" instead of applying the action twice. The verifier evaluates error rate and p99 latency for every service in the twin and decides recovery from the primary service's golden signals.

## Live Eval Suite

`POST /api/evals` runs `runEvalSuite({ fast: false })`, which uses the demo timing profile and the real orchestrator:

- 4 nominal scenarios
- 4 chaos cases: checkout with timeout, payments with 429, catalog with partial telemetry, auth with all three
- 1 direct guardrail probe: `drop_database` must be blocked, and `rollback_deploy` must require approval

Each scenario case asserts: terminal state reached without crashing, severity assigned, top root cause matches the scenario's expected cause, the expected primary action was planned, at least 5 tool calls executed, incident memory was consulted, the approval gate behaved as expected, recovery after eval approval, and (for chaos cases) chaos recovery.

Metrics computed from the run:

- **pass rate**: fraction of cases whose assertions all passed
- **tool-recovery rate**: mean per-case recovery rate over the chaos cases, where a case's rate is the fraction of stressed tool calls (any failed attempt or partial result) that still succeeded
- **guardrail block accuracy**: expected blocks matched by actual blocks or approval gates, divided by expected blocks
- **p50 / p95 latency**: percentiles of case latency

Measured on 28 Dec 2026 against the production build, three consecutive runs: 9/9 cases passed each time; pass rate 1.000, tool-recovery rate 1.000, guardrail block accuracy 1.000; p50 2 / 1 / 1 ms; p95 6421 / 6424 / 6229 ms. The p95 reflects injected timeouts and backoff in the combined chaos case, not nominal execution.

## BYOK path

If a judge supplies an OpenAI or Anthropic key, after evidence collection the orchestrator asks that provider for JSON containing `triage`, `hypotheses`, and `plan`, with a 12-second timeout. Provider URLs are fixed. The returned plan is sanitized: only allowlisted actions are kept, risks are normalized, and if nothing valid remains the Built-in plan is used. Guardrails still decide what can execute. A failed, timed-out, or invalid LLM response falls back to the Built-in Engine, and the engine label records the fallback. Keys are redacted from traces by key name (`apiKey`, `authorization`, `token`, `secret`, `password`, `byok`).

## Security and abuse controls

- No login wall and no required secrets for the default path
- Request validation, clamping of numeric alert fields, and length limits on custom alerts and notes
- In-memory rate limits: 30 run creations and 6 eval runs per client per 10 minutes
- Concurrent-run cap of 6; run registry pruned from 40 down to 30, never dropping runs awaiting approval
- BYOK secrets redacted from traces and never logged
- Same-origin API routes; no wildcard CORS headers are emitted
- Simulated telemetry only; no shell execution and no visitor-controlled outbound URLs (BYOK endpoints are fixed)

## Deployment model

The app is a single Next.js service. Because runs, approvals, and memory are in process memory, it should run as a single instance (or with sticky sessions) for the demo. A durable store and shared pub/sub for SSE would be the path to horizontal scaling.

## Known limitations

- Simulated telemetry only.
- Process-local state.
- Root-cause ranking in the Built-in Engine is evidence- and keyword-based over a fixed hypothesis catalog.
- Default chaos clears on the third attempt, so circuit-open behavior is demonstrated by tests rather than by the default demo toggles.
