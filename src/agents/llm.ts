import { withTimeout } from "@/lib/sleep";
import type { ByokConfig, Hypothesis, RemediationStep, TriageResult } from "@/lib/types";

const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

export interface LlmAssistResult {
  used: boolean;
  provider?: string;
  model?: string;
  latencyMs: number;
  note: string;
  triage?: Partial<TriageResult>;
  hypotheses?: Hypothesis[];
  plan?: RemediationStep[];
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
    const text = await withTimeout(callProvider(byok, payload), 12_000, "llm");
    const parsed = extractJson(text);
    return {
      used: true,
      provider: byok.provider,
      model: resolveModel(byok),
      latencyMs: Date.now() - started,
      note: "BYOK LLM returned structured reasoning. Deterministic guardrails still decide execution.",
      triage: parsed.triage as Partial<TriageResult> | undefined,
      hypotheses: Array.isArray(parsed.hypotheses) ? (parsed.hypotheses as Hypothesis[]) : undefined,
      plan: Array.isArray(parsed.plan) ? (parsed.plan as RemediationStep[]) : undefined,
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

async function callProvider(byok: ByokConfig, payload: unknown): Promise<string> {
  const prompt = [
    "You are an SRE incident copilot. Return ONLY JSON with keys triage, hypotheses, plan.",
    "Do not invent tool results. Use the provided evidence.",
    JSON.stringify(payload),
  ].join("\n");

  if (byok.provider === "anthropic") {
    const response = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": byok.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: resolveModel(byok),
        max_tokens: 1200,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!response.ok) throw new Error(`Anthropic HTTP ${response.status}`);
    const json = (await response.json()) as { content?: Array<{ text?: string }> };
    return json.content?.map((part) => part.text ?? "").join("\n") ?? "";
  }

  const response = await fetch(OPENAI_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${byok.apiKey}`,
    },
    body: JSON.stringify({
      model: resolveModel(byok),
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "Return valid JSON only." },
        { role: "user", content: prompt },
      ],
    }),
  });
  if (!response.ok) throw new Error(`OpenAI HTTP ${response.status}`);
  const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return json.choices?.[0]?.message?.content ?? "";
}

function resolveModel(byok: ByokConfig): string {
  if (byok.model && /^[a-zA-Z0-9._:-]{3,80}$/.test(byok.model)) return byok.model;
  return byok.provider === "anthropic" ? "claude-3-5-haiku-latest" : "gpt-4o-mini";
}

function extractJson(text: string): Record<string, unknown> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("LLM response did not contain JSON");
  return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
}
