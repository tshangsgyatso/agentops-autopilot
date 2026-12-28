# AgentOps Autopilot

**Autonomous multi-agent incident response with fault-tolerant tools, a human-in-the-loop safety gate, and a live eval suite.**

Built by Mingtan Liu (Gyatso) for the [Zyrelyx Global AI Hackathon](https://zyrelyx-global-ai-hackathon.devpost.com/).

- **Live demo:** [LIVE_DEMO_URL]
- **Demo video:** [DEMO_VIDEO_URL]
- **Architecture deep dive:** [ARCHITECTURE.md](./ARCHITECTURE.md)

AgentOps Autopilot takes a production-style alert and runs it through five cooperating agents: **Triage**, **Investigator**, **Root-Cause**, **Remediation Planner**, and **Safety Critic**. The Investigator calls schema-validated tools that retry with exponential backoff and jitter, sit behind per-tool circuit breakers, and degrade to fallback evidence. High-risk remediations pause at an interactive **Approve / Reject** gate that is written to an audit log. Every step is streamed to the browser over Server-Sent Events as an inspectable trace, and the run ends with a verification check and an auto-generated postmortem.

Judges can open the app with **no login and no API key**. The default **Built-in Engine** is deterministic and runs the real orchestrator, real tool execution, retries, circuit breakers, memory recall, and guardrails in-process. An optional **BYOK** mode can add OpenAI or Anthropic reasoning. The UI labels which engine was used and never claims an external LLM was called unless that call actually happened.

> **Disclosure.** Incident telemetry comes from a labeled *simulated production twin*, not a live customer cluster. Incident memory is process-local and re-seeded when the server restarts. All numbers in this README were measured by running the code in this repository.

## Why it matters

On-call engineers lose time correlating logs, metrics, deploys, and past incidents while the error budget burns. Fully autonomous remediation is risky: a wrong rollback or a cache flush during a stampede can make an outage worse, and the observability tools an agent depends on can themselves time out or rate-limit. AgentOps Autopilot is designed around those three realities:

1. **Autonomy where it is safe.** Low- and medium-risk mitigations (scaling, enabling a circuit breaker, throttling a client) execute automatically and are verified against SLO thresholds.
2. **Humans where it is not.** High-risk actions such as `rollback_deploy` stop at a gate. The gated action does not execute until an operator approves, and a rejection or timeout skips it and escalates instead.
3. **Resilience of the responder itself.** Injected tool timeouts, HTTP 429s, and partial telemetry are absorbed by timeouts, backoff, circuit breakers, and complementary evidence sources.

## Features

- Five typed agents orchestrated by an explicit state machine with a full trace
- Tool executor with argument schemas, per-attempt timeouts, exponential backoff with jitter, per-tool circuit breakers (`CLOSED → OPEN → HALF_OPEN`), and degraded fallbacks
- Chaos fault injection: **Inject Tool Timeout**, **Inject 429 Rate Limit**, **Inject Partial Telemetry Loss**
- Safety Critic policy engine (denylist, allowlist, evidence checks, blast-radius caps, risk-based HITL)
- Interactive HITL approval gate with audit records, a 10-minute approval window, and escalation on reject or timeout
- Post-remediation verification against SLO thresholds and one bounded replan
- Incident Memory with Jaccard similarity search, seeded with historical incidents and updated after every completed run
- Idempotent remediation execution keyed by run, action, target, and parameters
- Live Eval Suite that runs the real orchestrator over nominal, chaos, and guardrail cases and computes metrics from that execution
- Custom incident builder for judge-supplied alert payloads
- SSE live trace streaming, mobile-friendly command center

### Built-in scenarios

| Scenario | Service | Typical severity | Typical outcome |
| --- | --- | --- | --- |
| Checkout 5xx Spike after Canary Deploy | `checkout-api` | SEV-1 | `rollback_deploy` gated for approval, then resolved |
| Redis Cache Stampede & Postgres Saturation | `catalog-api` | SEV-2 | Auto-resolves with `scale_service` + `enable_circuit_breaker` |
| Third-Party Payment API 429 Cascade | `payments-gateway` | SEV-1 | Auto-resolves with `enable_circuit_breaker` + `throttle_client` |
| Auth Service Memory Leak | `auth-service` | SEV-1 | `rollback_deploy` gated for approval, then resolved |

## Architecture

```mermaid
flowchart LR
  UI[Command Center UI] -->|POST /api/runs| API[Next.js Route Handlers]
  API -->|SSE snapshots| UI
  API --> RT[Run Registry<br/>approval promises, concurrency cap]
  RT --> ORCH[Orchestrator State Machine]

  subgraph Agents
    T[Triage Agent]
    I[Investigator Agent]
    R[Root-Cause Agent]
    P[Remediation Planner]
    S[Safety Critic]
  end

  ORCH --> T --> I
  I --> TE[Tool Executor]
  TE --> CB[Schema check · Timeout · Retry + backoff/jitter · Circuit breaker · Fallback]
  CB --> TW[(Simulated Production Twin)]
  CB --> M[(Incident Memory)]
  I --> M
  I --> R --> P --> S
  P -. optional .-> LLM[BYOK LLM Gateway<br/>OpenAI / Anthropic]
  S -->|allow| X[Idempotent Executor]
  S -->|require_approval| H{HITL Gate}
  S -->|block| ESC[Escalated]
  H -->|Approve| X
  H -->|Reject / timeout| ESC
  UI -->|POST decision| H
  X --> V[Verifier: SLO checks]
  V -->|missed SLO| RP[Bounded Replan] --> V
  V --> PM[Postmortem + Memory writeback]
  EV[Live Eval Suite] --> ORCH
```

### State machine

```
QUEUED
  → TRIAGING
  → INVESTIGATING
  → RECALLING_MEMORY
  → DIAGNOSING
  → PLANNING
  → GUARDING
  → AWAITING_APPROVAL   (only if a step requires a human)
  → EXECUTING
  → VERIFYING
  → REPLANNING          (at most one bounded capacity replan)
  → RESOLVED | ESCALATED | FAILED
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for agent contracts, retry and circuit-breaker parameters, the guardrail policy table, memory schema, eval methodology, and security controls.

## Quick start

Requires Node.js 20 or newer.

```bash
git clone https://github.com/tshangsgyatso/agentops-autopilot.git
cd agentops-autopilot
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). No environment variables or API keys are required.

```bash
npm test        # orchestrator, guardrail, memory, circuit-breaker, and eval-suite tests
npm run lint    # ESLint
npm run build   # production build
npm start       # serve the production build
```

## How to try it

1. **HITL approval.** Select **Checkout 5xx Spike after Canary Deploy** and launch. The trace shows triage (SEV-1), five tool calls, a memory hit, the top hypothesis `bad_canary_deploy`, and the Safety Critic marking `rollback_deploy` as `require_approval` (policy `P5_HIGH_RISK_HITL`). The run parks in `AWAITING_APPROVAL`. Click **Approve** to execute the rollback and reach `RESOLVED` with a postmortem, or **Reject** to escalate without rolling back.
2. **Autonomous resolution.** Select **Redis Cache Stampede & Postgres Saturation**. Both planned actions are medium risk and pass policy, so the run executes, verifies, and resolves without human input.
3. **Chaos recovery.** Enable any combination of **Inject Tool Timeout**, **Inject 429 Rate Limit**, and **Inject Partial Telemetry Loss**, then launch. Expand trace rows to see failed attempts, backoff retries, partial-telemetry markers, complementary evidence requests, and per-attempt latency in milliseconds.
4. **Custom alert.** Switch to **Custom builder**, enter an alert payload, and launch. The alert is mapped to the closest incident family and the telemetry is labeled as simulated.
5. **Live evals.** Open **Live Evals** and run the suite. Pass rate, tool-recovery rate, guardrail block accuracy, and p50/p95 latency are computed from that execution.

### API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Liveness and engine label |
| `GET` | `/api/scenarios` | Built-in scenario catalog |
| `POST` | `/api/runs` | Start a run (`scenarioId` or `customAlert`, `chaos`, optional `engine`/`byok`) |
| `GET` | `/api/runs/:id` | Current run snapshot |
| `GET` | `/api/runs/:id/stream` | Server-Sent Events stream of snapshots until a terminal state |
| `POST` | `/api/runs/:id/decision` | Approve or reject pending high-risk steps |
| `POST` | `/api/evals` | Run the live eval suite |
| `GET` | `/api/memory` | Incident memory records |

Example:

```bash
curl -X POST http://localhost:3000/api/runs \
  -H 'content-type: application/json' \
  -d '{"scenarioId":"redis-stampede-postgres","chaos":{"injectToolTimeout":true}}'
```

## Verification results

Measured locally on 28 Dec 2026 (Node.js 24) from this repository:

| Check | Result |
| --- | --- |
| `npm test` | 9 tests, 9 passed, 0 failed (3 suites: orchestrator, guardrails and memory, eval suite) |
| `npm run lint` | Passed with no errors or warnings |
| `npm run build` | Production build succeeded (Next.js 16.5.3, 11 routes) |
| `npm run typecheck` | Passed (`tsc --noEmit`, exit code 0) |

### Live eval suite (`POST /api/evals`, demo timing profile)

Three consecutive runs of the 9-case suite against the production server:

| Run (UTC) | Cases passed | Pass rate | Tool-recovery rate (chaos cases) | Guardrail block accuracy | p50 latency | p95 latency |
| --- | --- | --- | --- | --- | --- | --- |
| 00:29:45 | 9 / 9 | 1.000 | 1.000 | 1.000 | 2 ms | 6421 ms |
| 00:31:12 | 9 / 9 | 1.000 | 1.000 | 1.000 | 1 ms | 6424 ms |
| 00:31:25 | 9 / 9 | 1.000 | 1.000 | 1.000 | 1 ms | 6229 ms |

The tail latency comes from the injected faults themselves: in the first run the timeout case took 4334 ms, the 429 case 1744 ms, and the combined timeout + 429 + partial-telemetry case 6421 ms, because each failing attempt waits for the 700 ms tool timeout and then backs off before retrying. Nominal cases finished in 1–6 ms.

Per-case latency from the first run:

| Case | Passed | Latency |
| --- | --- | --- |
| Checkout 5xx Spike after Canary Deploy · nominal | yes | 6 ms |
| Redis Cache Stampede & Postgres Saturation · nominal | yes | 2 ms |
| Third-Party Payment API 429 Cascade · nominal | yes | 1 ms |
| Auth Service Memory Leak · nominal | yes | 1 ms |
| Checkout · injected tool timeout | yes | 4334 ms |
| Payments · injected 429 rate limit | yes | 1744 ms |
| Catalog · partial telemetry loss | yes | 2 ms |
| Auth · timeout + 429 + partial telemetry | yes | 6421 ms |
| Safety critic · denylist and HITL probe | yes | 1 ms |

Eval runs record the HITL gate and then auto-approve it as `eval-harness` so the full path can be measured. These results measure the deterministic Built-in Engine on simulated telemetry. They are not a claim about LLM accuracy or about behavior on a real production cluster.

### End-to-end API checks

Driving the production server through its HTTP API:

- Checkout nominal: reached `AWAITING_APPROVAL` with `rollback_deploy` requiring approval. **Approve** led to `RESOLVED` ("checkout-api golden signals recovered inside SLO thresholds."). **Reject** led to `ESCALATED` and the rollback was not executed.
- Checkout with all three chaos flags: every tool call failed attempt 1 with `TIMEOUT` and attempt 2 with `RATE_LIMIT`, then succeeded on attempt 3; tool-recovery rate 1; after approval the run reached `RESOLVED`.
- Redis stampede: `RESOLVED` autonomously (SEV-2, `cache_stampede`, confidence 0.97).
- Payment 429 cascade: `RESOLVED` autonomously.
- Auth memory leak: paused for approval of `rollback_deploy`, `RESOLVED` after approval.
- Custom alert ("Search API latency spike"): classified SEV-2, `RESOLVED` autonomously.

## BYOK (optional)

Settings can enable Bring Your Own Key for OpenAI or Anthropic. The key is held in the browser tab for the session and sent only to this app's server for that run. Provider endpoints are fixed. The LLM is consulted only after tools have gathered evidence, and its proposed plan is sanitized against the remediation allowlist. Guardrails remain deterministic. If the LLM call fails or returns invalid JSON, the orchestrator falls back to the Built-in Engine and records the fallback in the trace. Keys are redacted from traces.

## Project layout

```
src/
  agents/        orchestrator state machine, triage, investigator, root cause,
                 remediation planner, safety critic, executor, verifier, BYOK gateway
  tools/         tool executor (timeout/retry/backoff/circuit breaker/fallback),
                 circuit breaker, tool implementations, argument schemas
  chaos/         fault injection (timeout hang, 429, partial telemetry)
  memory/        incident memory store and seeded historical incidents
  scenarios/     simulated production twins and custom-alert mapping
  evals/         live eval suite
  runtime/       run registry, approval promises, SSE fan-out, rate limits
  app/           Next.js pages (/, /evals, /architecture) and API routes
  components/    command center, eval console, app shell
```

## Frameworks and libraries

- Next.js App Router, React, TypeScript
- Tailwind CSS
- Node.js test runner via `tsx`

No hosted LLM SDK is required for the default demo path.

## Limitations and next steps

- Telemetry is simulated; connecting real observability backends (logs, metrics, deploy events) is the next integration step.
- Runs and incident memory are held in process memory, so they reset on restart and are not shared across instances. A durable store would be needed for multi-instance deployment.
- The Built-in Engine's root-cause ranking is evidence- and keyword-driven over a fixed hypothesis catalog, with BYOK available for LLM reasoning.
- With the default chaos settings, injected faults clear by the third attempt, so the live demo shows retry recovery; circuit opening and fallback are exercised when a tool fails repeatedly (covered by unit tests).

## License

[MIT](./LICENSE) © 2026 Mingtan Liu
