import { sanitizeText } from "@/lib/redact";
import type { AlertPayload, ByokConfig, ChaosFlags, EngineMode, RunRequest } from "@/lib/types";
import { DEFAULT_CHAOS } from "@/lib/types";

export function parseRunRequest(body: unknown): RunRequest {
  const input = (body ?? {}) as Record<string, unknown>;
  const chaosInput = (input.chaos ?? {}) as Record<string, unknown>;
  const chaos: ChaosFlags = {
    injectToolTimeout: Boolean(chaosInput.injectToolTimeout),
    injectRateLimit: Boolean(chaosInput.injectRateLimit),
    injectPartialTelemetryLoss: Boolean(chaosInput.injectPartialTelemetryLoss),
  };

  const engine: EngineMode = input.engine === "byok" ? "byok" : "builtin";
  const byok = parseByok(input.byok);
  const scenarioId = typeof input.scenarioId === "string" ? sanitizeText(input.scenarioId, 80) : undefined;
  const customAlert = input.customAlert ? parseAlert(input.customAlert) : undefined;

  if (!scenarioId && !customAlert) {
    throw new Error("Provide scenarioId or customAlert");
  }

  return {
    scenarioId: customAlert ? undefined : scenarioId,
    customAlert,
    chaos: chaos ?? DEFAULT_CHAOS,
    engine: byok ? engine : "builtin",
    byok: engine === "byok" ? byok : undefined,
  };
}

function parseAlert(value: unknown): AlertPayload {
  const input = (value ?? {}) as Record<string, unknown>;
  const title = sanitizeText(input.title, 160);
  const service = sanitizeText(input.service, 80);
  const summary = sanitizeText(input.summary, 800);
  if (!title || !service || !summary) {
    throw new Error("Custom alert requires title, service, and summary");
  }
  return {
    title,
    service,
    summary,
    errorRate: optionalNumber(input.errorRate, 0, 1),
    p99LatencyMs: optionalNumber(input.p99LatencyMs, 0, 60_000),
    saturation: optionalNumber(input.saturation, 0, 1),
    startedAt: typeof input.startedAt === "string" ? sanitizeText(input.startedAt, 40) : undefined,
  };
}

function parseByok(value: unknown): ByokConfig | undefined {
  if (!value || typeof value !== "object") return undefined;
  const input = value as Record<string, unknown>;
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (!apiKey) return undefined;
  if (apiKey.length > 200) throw new Error("API key is too long");
  const provider = input.provider === "anthropic" ? "anthropic" : "openai";
  const model = typeof input.model === "string" ? sanitizeText(input.model, 80) : undefined;
  return { provider, apiKey, model };
}

function optionalNumber(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || Number.isNaN(value)) return undefined;
  return Math.min(max, Math.max(min, value));
}

export function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}
