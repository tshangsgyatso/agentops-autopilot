import { sanitizeText } from "@/lib/redact";
import type { AlertPayload, ByokConfig, ChaosFlags, EngineMode, MemoryRecord, RunRequest } from "@/lib/types";
import { DEFAULT_CHAOS } from "@/lib/types";
import { validateSessionMemory } from "@/memory/session";

export function parseRunRequest(body: unknown): RunRequest {
  const input = (body ?? {}) as Record<string, unknown>;
  const chaosInput = (input.chaos ?? {}) as Record<string, unknown>;
  const chaos: ChaosFlags = {
    injectToolTimeout: Boolean(chaosInput.injectToolTimeout),
    injectRateLimit: Boolean(chaosInput.injectRateLimit),
    injectPartialTelemetryLoss: Boolean(chaosInput.injectPartialTelemetryLoss),
    injectSustainedOutage: Boolean(chaosInput.injectSustainedOutage),
  };
  const requested: EngineMode = input.engine === "byok" ? "byok" : input.engine === "builtin" ? "builtin" : "hosted";
  const byok = parseByok(input.byok);
  const engine: EngineMode = requested === "byok" && byok ? "byok" : requested === "byok" || requested === "hosted" ? "hosted" : "builtin";
  const scenarioId = typeof input.scenarioId === "string" ? sanitizeText(input.scenarioId, 80) : undefined;
  const customAlert = input.customAlert ? parseAlert(input.customAlert) : undefined;
  if (!scenarioId && !customAlert) throw new Error("Provide scenarioId or customAlert");
  const seed = typeof input.seed === "number" && Number.isFinite(input.seed) ? Math.abs(Math.floor(input.seed)) % 1_000_000_000 : undefined;
  const sessionMemory: MemoryRecord[] = validateSessionMemory(input.sessionMemory);
  return {
    scenarioId: customAlert ? undefined : scenarioId,
    customAlert,
    chaos: chaos ?? DEFAULT_CHAOS,
    engine,
    byok: engine === "byok" ? byok : undefined,
    seed,
    sessionMemory,
    investigationMode: input.investigationMode === "fixed" ? "fixed" : "adaptive",
    memoryEnabled: input.memoryEnabled === false ? false : true,
    operatorNonce: requireOperatorNonce(input.operatorNonce),
    ingestSource: typeof input.ingestSource === "string" ? sanitizeText(input.ingestSource, 40) : undefined,
  };
}

function parseProvider(value: unknown): ByokConfig["provider"] {
  if (value === "anthropic" || value === "openrouter" || value === "xai") return value;
  return "openai";
}

function parseAlert(value: unknown): AlertPayload {
  const input = (value ?? {}) as Record<string, unknown>;
  const title = sanitizeText(input.title, 160);
  const service = sanitizeText(input.service, 80);
  const summary = sanitizeText(input.summary, 800);
  if (!title || !service || !summary) throw new Error("Custom alert requires title, service, and summary");
  return {
    title,
    service,
    summary,
    errorRate: optionalNumber(input.errorRate, 0, 1),
    p99LatencyMs: optionalNumber(input.p99LatencyMs, 0, 60_000),
    saturation: optionalNumber(input.saturation, 0, 1),
  };
}

function parseByok(value: unknown): ByokConfig | undefined {
  if (!value || typeof value !== "object") return undefined;
  const input = value as Record<string, unknown>;
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (!apiKey) return undefined;
  if (apiKey.length > 200) throw new Error("API key is too long");
  return {
    provider: parseProvider(input.provider),
    apiKey,
    model: typeof input.model === "string" ? sanitizeText(input.model, 80) : undefined,
  };
}

function optionalNumber(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || Number.isNaN(value)) return undefined;
  return Math.min(max, Math.max(min, value));
}

function requireOperatorNonce(value: unknown): string {
  const nonce = typeof value === "string" ? sanitizeText(value, 80) : "";
  if (nonce.length < 8) throw new Error("operatorNonce is required");
  return nonce;
}

export function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}
