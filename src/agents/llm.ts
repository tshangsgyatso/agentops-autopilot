import { extractJson, validateAssist } from "@/agents/llmSchema";
import { withTimeout } from "@/lib/sleep";
import type { ByokConfig, Hypothesis, LlmProvider, LlmUsage, RemediationStep, TriageResult } from "@/lib/types";
import { TOOL_SCHEMAS } from "@/tools/schemas";

const ENDPOINTS: Record<LlmProvider, string> = {
  openai: "https://api.openai.com/v1/chat/completions",
  anthropic: "https://api.anthropic.com/v1/messages",
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
  xai: "https://api.x.ai/v1/chat/completions",
};

const DEFAULT_MODELS: Record<LlmProvider, string> = {
  openai: "gpt-4o-mini",
  anthropic: "claude-sonnet-4-20250514",
  openrouter: "openai/gpt-4o-mini",
  xai: "grok-3-mini",
};

const COST_PER_MILLION: Record<LlmProvider, { prompt: number; completion: number }> = {
  openai: { prompt: 0.15, completion: 0.6 },
  anthropic: { prompt: 3, completion: 15 },
  openrouter: { prompt: 0.15, completion: 0.6 },
  xai: { prompt: 0.3, completion: 0.5 },
};

export interface LlmAssistResult {
  used: boolean;
  provider?: string;
  model?: string;
  latencyMs: number;
  note: string;
  triage?: Partial<TriageResult>;
  hypotheses?: Hypothesis[];
  plan?: RemediationStep[];
  usage?: LlmUsage;
  error?: string;
}

export async function maybeAssistWithLlm(
  byok: ByokConfig | undefined,
  payload: unknown,
): Promise<LlmAssistResult> {
  if (!byok?.apiKey) {
    return { used: false, latencyMs: 0, note: "Built-in Engine: no external LLM call was made." };
  }

  const started = Date.now();
  try {
    const result = await withTimeout(callProvider(byok, payload), 12_000, "llm");
    const parsed = extractJson(result.text);
    validateAssist(parsed);
    return {
      used: true,
      provider: byok.provider,
      model: resolveModel(byok),
      latencyMs: Date.now() - started,
      note: "BYOK LLM returned schema-validated reasoning. Deterministic guardrails still decide execution.",
      triage: parsed.triage as Partial<TriageResult> | undefined,
      hypotheses: Array.isArray(parsed.hypotheses) ? (parsed.hypotheses as Hypothesis[]) : undefined,
      plan: Array.isArray(parsed.plan) ? (parsed.plan as RemediationStep[]) : undefined,
      usage: result.usage,
    };
  } catch (error) {
    return {
      used: false,
      provider: byok.provider,
      model: resolveModel(byok),
      latencyMs: Date.now() - started,
      note: "BYOK LLM failed; orchestrator fell back to the Built-in Engine.",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function callProvider(byok: ByokConfig, payload: unknown): Promise<{ text: string; usage: LlmUsage }> {
  const prompt = [
    "You are an SRE incident copilot. Return ONLY JSON with keys triage, hypotheses, plan.",
    "Do not invent tool results. Use the provided evidence.",
    `Available read-only tools: ${Object.keys(TOOL_SCHEMAS).join(", ")}`,
    JSON.stringify(payload),
  ].join("\n");
  const model = resolveModel(byok);

  if (byok.provider === "anthropic") {
    const response = await fetch(ENDPOINTS.anthropic, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": byok.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 1200,
        tools: Object.values(TOOL_SCHEMAS).map((schema) => ({
          name: schema.name,
          description: schema.description,
          input_schema: schema.parameters,
        })),
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!response.ok) throw new Error(`Anthropic HTTP ${response.status}`);
    const json = (await response.json()) as {
      content?: Array<{ type?: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const text = json.content?.map((part) => part.text ?? "").join("\n") ?? "";
    return { text, usage: usageOf(byok.provider, json.usage?.input_tokens ?? 0, json.usage?.output_tokens ?? 0) };
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${byok.apiKey}`,
  };
  if (byok.provider === "openrouter") headers["HTTP-Referer"] = "https://agentops-autopilot.local";

  const response = await fetch(ENDPOINTS[byok.provider], {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: "json_object" },
      tools: Object.values(TOOL_SCHEMAS).map((schema) => ({
        type: "function",
        function: { name: schema.name, description: schema.description, parameters: schema.parameters },
      })),
      messages: [
        { role: "system", content: "Return valid JSON only." },
        { role: "user", content: prompt },
      ],
    }),
  });
  if (!response.ok) throw new Error(`${byok.provider} HTTP ${response.status}`);
  const json = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  return {
    text: json.choices?.[0]?.message?.content ?? "",
    usage: usageOf(byok.provider, json.usage?.prompt_tokens ?? 0, json.usage?.completion_tokens ?? 0),
  };
}

function resolveModel(byok: ByokConfig): string {
  if (byok.model && /^[a-zA-Z0-9._:/-]{3,80}$/.test(byok.model)) {
    if (/claude-3-5-haiku-latest/.test(byok.model)) return DEFAULT_MODELS.anthropic;
    return byok.model;
  }
  return DEFAULT_MODELS[byok.provider];
}

function usageOf(provider: LlmProvider, promptTokens: number, completionTokens: number): LlmUsage {
  const rates = COST_PER_MILLION[provider];
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    estimatedCostUsd: Number((((promptTokens * rates.prompt) + (completionTokens * rates.completion)) / 1_000_000).toFixed(6)),
  };
}

