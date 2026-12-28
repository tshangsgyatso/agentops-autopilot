import { jaccard, tokenize } from "@/lib/sleep";
import type { FaultClass, MemoryHit, MemoryRecord, RemediationActionType } from "@/lib/types";
import { SEED_MEMORY } from "@/memory/seed";

const MAX_SESSION = 50;

export function validateSessionMemory(input: unknown): MemoryRecord[] {
  if (input == null) return [];
  if (!Array.isArray(input)) throw new Error("sessionMemory must be an array");
  if (input.length > MAX_SESSION) throw new Error("sessionMemory exceeds 50 records");
  return input.map((item, index) => parseRecord(item, index));
}

export function mergeMemory(session: MemoryRecord[], includeSeed = true): MemoryRecord[] {
  const merged = [...(includeSeed ? SEED_MEMORY : []), ...session];
  return dedupeMemory(merged).slice(0, 80);
}

export function dedupeMemory(records: MemoryRecord[]): MemoryRecord[] {
  const out: MemoryRecord[] = [];
  for (const record of records) {
    const duplicate = out.some((existing) => nearIdentical(existing, record));
    if (!duplicate) out.push(record);
  }
  return out;
}

function nearIdentical(left: MemoryRecord, right: MemoryRecord): boolean {
  if (left.faultClass !== right.faultClass || left.outcome !== right.outcome || left.successfulAction !== right.successfulAction) {
    return false;
  }
  if (left.signalFingerprint === right.signalFingerprint) return true;
  const a = new Set(left.signalFingerprint.split("|").filter(Boolean));
  const b = new Set(right.signalFingerprint.split("|").filter(Boolean));
  if (a.size === 0 && b.size === 0) return left.service === right.service;
  let overlap = 0;
  for (const signal of a) if (b.has(signal)) overlap += 1;
  const union = a.size + b.size - overlap;
  return union > 0 && overlap / union >= 0.75;
}

export function searchMemory(records: MemoryRecord[], query: { service?: string; text: string; limit?: number }): MemoryHit[] {
  const queryTokens = tokenize(query.text);
  return records
    .map((record) => {
      const tokens = tokenize(`${record.service} ${record.title} ${record.faultClass} ${record.signalFingerprint} ${record.successfulAction}`);
      let similarity = jaccard(queryTokens, tokens);
      const fingerprintTokens = tokenize(record.signalFingerprint.replaceAll("|", " ").replaceAll("_", " "));
      const fingerprintHits = fingerprintTokens.filter((token) => queryTokens.includes(token) || query.text.toLowerCase().includes(token)).length;
      if (fingerprintHits >= 2) similarity += 0.18;
      if (query.service && record.service === query.service) similarity += 0.05;
      return { record, similarity: Math.min(1, similarity) };
    })
    .filter((item) => item.similarity >= 0.08)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, query.limit ?? 4)
    .map(({ record, similarity }) => ({
      incidentId: record.id,
      title: record.title,
      service: record.service,
      rootCause: record.faultClass,
      remediation: record.successfulAction,
      similarity: Number(similarity.toFixed(3)),
      outcome: record.outcome,
      faultClass: record.faultClass,
    }));
}

export function memoryPriors(records: MemoryRecord[], fingerprint: string): Record<string, number> {
  const priors: Record<string, number> = {};
  const query = new Set(fingerprint.split("|").filter(Boolean));
  for (const record of records) {
    const signals = new Set(record.signalFingerprint.split("|").filter(Boolean));
    let overlap = 0;
    for (const signal of query) if (signals.has(signal)) overlap += 1;
    if (overlap < 2) continue;
    const union = new Set([...query, ...signals]).size;
    const similarity = union === 0 ? 0 : overlap / union;
    if (similarity < 0.34) continue;
    const weight = similarity;
    if (record.outcome === "resolved") priors[record.faultClass] = (priors[record.faultClass] ?? 0) + 0.95 * weight;
    else priors[record.faultClass] = (priors[record.faultClass] ?? 0) - 0.4 * weight;
  }
  return priors;
}

export function memoryActionPrior(records: MemoryRecord[], faultClass: FaultClass): RemediationActionType | null {
  const hit = records.find((record) => record.faultClass === faultClass && record.outcome === "resolved");
  return hit && hit.successfulAction !== "none" ? hit.successfulAction : null;
}

function parseRecord(value: unknown, index: number): MemoryRecord {
  if (!value || typeof value !== "object") throw new Error(`sessionMemory[${index}] is invalid`);
  const item = value as Record<string, unknown>;
  const faultClass = String(item.faultClass ?? "");
  const outcome = String(item.outcome ?? "");
  if (!faultClass || faultClass.length > 40) throw new Error(`sessionMemory[${index}] faultClass invalid`);
  if (!["resolved", "escalated", "failed"].includes(outcome)) throw new Error(`sessionMemory[${index}] outcome invalid`);
  return {
    id: String(item.id ?? `session_${index}`).slice(0, 80),
    faultClass: faultClass as FaultClass,
    signalFingerprint: String(item.signalFingerprint ?? "").slice(0, 240),
    successfulAction: (String(item.successfulAction ?? "none").slice(0, 40) as MemoryRecord["successfulAction"]),
    outcome: outcome as MemoryRecord["outcome"],
    service: String(item.service ?? "").slice(0, 80),
    title: String(item.title ?? "").slice(0, 160),
    createdAt: String(item.createdAt ?? "").slice(0, 40),
  };
}
