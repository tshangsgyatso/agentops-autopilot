import { extractJson, readModelProposal, validateAssist } from "@/agents/llmSchema";
import { withTimeout } from "@/lib/sleep";
import type { Hypothesis, LlmUsage, ModelProposalHypothesis, ModelProposalStep, RemediationStep } from "@/lib/types";
import { CircuitBreaker } from "@/tools/circuitBreaker";
import { recordHostedModelNeurons, reserveHostedModelCall } from "@/runtime/modelQuota";

export const HOSTED_MODEL_ID = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const HOSTED_MODEL_PROVIDER = "cloudflare";
export const DEFAULT_AI_PROXY_URL = "https://agentops-autopilot-ai.tshangsgyatso.workers.dev/v1/chat";
export const AI_PROXY_CLIENT_TAG = "agentops-autopilot";
export const HUMAN_CHECK_FALLBACK = "human check not completed";
const HOSTED_TIMEOUT_MS = 30_000;
const TICKET_TIMEOUT_MS = 10_000;
const PROXY_MAX_TOKENS = 3_000;
const INPUT_NEURONS_PER_MILLION = 26_668;
const OUTPUT_NEURONS_PER_MILLION = 204_805;

const breakerState = globalThis as unknown as { __agentopsHostedBreaker?: CircuitBreaker };

function breaker(): CircuitBreaker {
  breakerState.__agentopsHostedBreaker ??= new CircuitBreaker("llm-gateway", 3, 30_000);
  return breakerState.__agentopsHostedBreaker;
}

export function resetHostedModelBreakerForTests(): void {
  breakerState.__agentopsHostedBreaker = new CircuitBreaker("llm-gateway", 3, 30_000);
}

export function aiProxyUrl(): string {
  const raw = process.env.AGENTOPS_AI_PROXY_URL;
  if (raw === undefined) return DEFAULT_AI_PROXY_URL;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "off") return "";
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" ? url.toString() : "";
  } catch {
    return "";
  }
}

export function aiProxyTicketUrl(): string {
  const chat = aiProxyUrl();
  if (!chat) return "";
  const url = new URL(chat);
  url.pathname = url.pathname.replace(/\/v1\/chat\/?$/, "/v1/ticket");
  if (!url.pathname.endsWith("/v1/ticket")) url.pathname = "/v1/ticket";
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function hostedModelConfigured(): boolean {
  return Boolean(aiProxyUrl());
}

export async function exchangeTurnstileTicket(turnstileToken: string, remoteip?: string): Promise<string | null> {
  const ticketUrl = aiProxyTicketUrl();
  const token = turnstileToken.trim();
  if (!ticketUrl || !token || token.length > 4096) return null;
  try {
    const response = await fetch(ticketUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-agentops-client": AI_PROXY_CLIENT_TAG,
      },
      body: JSON.stringify({
        turnstileToken: token,
        ...(remoteip && remoteip !== "local" ? { remoteip: remoteip.slice(0, 64) } : {}),
      }),
      signal: AbortSignal.timeout(TICKET_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const json = (await response.json()) as { ok?: boolean; ticket?: unknown };
    return json.ok === true && typeof json.ticket === "string" && json.ticket.includes(".") ? json.ticket : null;
  } catch {
    return null;
  }
}

export interface HostedAssistResult {
  used: boolean;
  provider: string;
  model: string;
  latencyMs: number;
  note: string;
  hypotheses?: Hypothesis[];
  plan?: RemediationStep[];
  proposedHypotheses?: ModelProposalHypothesis[];
  proposedPlan?: ModelProposalStep[];
  usage?: LlmUsage;
  rawExcerpt?: string;
  error?: string;
  fallbackReason?: string;
}

export async function assistWithHostedModel(
  payload: unknown,
  clientKey: string,
  clientSession?: string,
  ticket?: string,
): Promise<HostedAssistResult> {
  const model = HOSTED_MODEL_ID;
  if (!ticket) {
    return fallback(model, 0, HUMAN_CHECK_FALLBACK);
  }
  if (!hostedModelConfigured()) {
    return fallback(model, 0, "hosted model proxy is disabled");
  }
  if (!breaker().canExecute()) {
    return fallback(model, 0, "hosted model circuit breaker is open");
  }
  const quota = await reserveHostedModelCall(clientKey, clientSession);
  if (!quota.ok) {
    return fallback(model, 0, quota.reason);
  }

  const started = Date.now();
  try {
    const result = await withTimeout(callProxy(aiProxyUrl(), payload, ticket), HOSTED_TIMEOUT_MS, "hosted model");
    let proposed = { hypotheses: [] as ModelProposalHypothesis[], plan: [] as ModelProposalStep[] };
    try {
      proposed = readModelProposal(extractJson(result.text));
    } catch {
      proposed = { hypotheses: [], plan: [] };
    }
    try {
      const parsed = extractJson(result.text);
      const validated = validateAssist(parsed, { requireComplete: true });
      if (!validated) throw new Error("LLM response failed schema validation");
      breaker().recordSuccess();
      await recordHostedModelNeurons(result.usage.neurons ?? estimateNeurons(result.usage.promptTokens, result.usage.completionTokens));
      return {
        used: true,
        provider: HOSTED_MODEL_PROVIDER,
        model,
        latencyMs: Date.now() - started,
        note: "Cloudflare Workers AI proxy returned schema-validated reasoning. The Safety Critic still decides execution.",
        hypotheses: validated.hypotheses,
        plan: validated.plan,
        proposedHypotheses: proposed.hypotheses,
        proposedPlan: proposed.plan,
        usage: result.usage,
        rawExcerpt: result.text.slice(0, 800),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isProviderFailure(message)) breaker().recordFailure();
      return {
        ...fallback(model, Date.now() - started, message),
        proposedHypotheses: proposed.hypotheses,
        proposedPlan: proposed.plan,
        rawExcerpt: result.text.slice(0, 800),
        error: message,
      };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isProviderFailure(message)) breaker().recordFailure();
    return {
      ...fallback(model, Date.now() - started, message),
      error: message,
    };
  }
}

function fallback(model: string, latencyMs: number, reason: string): HostedAssistResult {
  return {
    used: false,
    provider: HOSTED_MODEL_PROVIDER,
    model,
    latencyMs,
    note: `Built-in Engine fallback: ${reason}.`,
    fallbackReason: reason,
  };
}

function isProviderFailure(message: string): boolean {
  return /HTTP (429|5\d\d)|timed out|fetch failed|network|quota|ECONNRESET|ENOTFOUND|AbortError/i.test(message);
}

function incidentPrompt(payload: unknown): string {
  return [
    "You are an SRE incident copilot inside a guarded agent loop.",
    "Return ONLY JSON. No markdown.",
    "Schema: {\"hypotheses\":[{\"id\":\"dependency_rate_limit\",\"title\":\"short title\",\"confidence\":0.8,\"rationale\":\"short reason\"}],\"plan\":[{\"action\":\"enable_circuit_breaker\",\"target\":\"service-name\",\"params\":{},\"rationale\":\"short reason\"}]}",
    "hypothesis.id must be one of: bad_deploy, memory_leak, cache_stampede, dependency_rate_limit, db_lock_contention, queue_backlog, disk_exhaustion, cert_or_dns_failure, traffic_surge, config_drift, unknown.",
    "plan.action must be one of: rollback_deploy, scale_service, enable_circuit_breaker, flush_cache, throttle_client, expand_connection_pool, increase_retries, forward_fix_schema.",
    "confidence is a number from 0 to 1. plan must be an array. Do not invent tool results.",
    "Do not recommend kubectl rollout undo for a schema-incompatible rollback.",
    "Keep reasoning brief. The JSON answer must be complete.",
    JSON.stringify(compactPayload(payload)),
  ].join("\n");
}

function compactPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const input = payload as {
    alert?: { title?: string; service?: string; summary?: string };
    evidence?: Array<{ source?: string; summary?: string; signals?: string[] }>;
    hypotheses?: Array<{ id?: string; title?: string; confidence?: number }>;
    plan?: Array<{ action?: string; target?: string }>;
  };
  return {
    alert: {
      title: input.alert?.title,
      service: input.alert?.service,
      summary: input.alert?.summary,
    },
    evidence: (input.evidence ?? []).slice(0, 8).map((item) => ({
      source: item.source,
      summary: item.summary,
      signals: item.signals?.slice(0, 6),
    })),
    hypotheses: (input.hypotheses ?? []).slice(0, 3).map((item) => ({
      id: item.id,
      title: item.title,
      confidence: item.confidence,
    })),
    plan: (input.plan ?? []).slice(0, 3).map((item) => ({
      action: item.action,
      target: item.target,
    })),
  };
}

async function callProxy(url: string, payload: unknown, ticket: string): Promise<{ text: string; usage: LlmUsage }> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-agentops-client": AI_PROXY_CLIENT_TAG,
      "x-agentops-ticket": ticket,
    },
    body: JSON.stringify({
      model: HOSTED_MODEL_ID,
      messages: [
        { role: "system", content: "Return valid JSON only." },
        { role: "user", content: incidentPrompt(payload) },
      ],
      max_tokens: PROXY_MAX_TOKENS,
      temperature: 0,
    }),
    signal: AbortSignal.timeout(HOSTED_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Workers AI proxy HTTP ${response.status}`);
  const json = (await response.json()) as {
    result?: {
      choices?: Array<{ finish_reason?: string; message?: { content?: unknown } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; neurons?: number };
    };
  };
  const choice = json.result?.choices?.[0];
  const content = choice?.message?.content;
  const text = typeof content === "string" ? content : "";
  if (!text.trim()) {
    const reason = choice?.finish_reason === "length" ? "Workers AI proxy response hit the token limit with empty content" : "Workers AI proxy response did not contain model text";
    throw new Error(reason);
  }
  return { text, usage: usageFrom(json.result?.usage) };
}

function usageFrom(usageSource?: { prompt_tokens?: number; completion_tokens?: number; neurons?: number }): LlmUsage {
  const promptTokens = usageSource?.prompt_tokens ?? 0;
  const completionTokens = usageSource?.completion_tokens ?? 0;
  const neurons = typeof usageSource?.neurons === "number" ? usageSource.neurons : estimateNeurons(promptTokens, completionTokens);
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    estimatedCostUsd: 0,
    neurons,
    billing: "free-allocation",
  };
}

function estimateNeurons(promptTokens: number, completionTokens: number): number {
  return Number((((promptTokens * INPUT_NEURONS_PER_MILLION) + (completionTokens * OUTPUT_NEURONS_PER_MILLION)) / 1_000_000).toFixed(4));
}
