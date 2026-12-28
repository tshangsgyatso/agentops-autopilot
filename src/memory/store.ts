import { jaccard, tokenize } from "@/lib/sleep";
import type { IncidentMemoryRecord, MemoryHit } from "@/lib/types";
import { SEEDED_INCIDENTS } from "@/memory/seed";

interface MemoryState {
  records: IncidentMemoryRecord[];
}

const globalStore = globalThis as unknown as { __agentopsMemory?: MemoryState };

function state(): MemoryState {
  if (!globalStore.__agentopsMemory) {
    globalStore.__agentopsMemory = { records: structuredClone(SEEDED_INCIDENTS) };
  }
  return globalStore.__agentopsMemory;
}

export function resetMemoryForTests(): void {
  globalStore.__agentopsMemory = { records: structuredClone(SEEDED_INCIDENTS) };
}

export function listMemory(): IncidentMemoryRecord[] {
  return structuredClone(state().records);
}

export function rememberIncident(record: IncidentMemoryRecord): void {
  const records = state().records;
  const existing = records.findIndex((item) => item.id === record.id);
  if (existing >= 0) records[existing] = record;
  else records.unshift(record);
  if (records.length > 200) records.length = 200;
}

export function searchIncidentMemory(query: {
  service?: string;
  text: string;
  limit?: number;
}): MemoryHit[] {
  const queryTokens = tokenize(`${query.service ?? ""} ${query.text}`);
  const scored = state()
    .records.map((record) => {
      const recordTokens = tokenize(
        `${record.service} ${record.title} ${record.symptoms.join(" ")} ${record.rootCause} ${record.tags.join(" ")}`,
      );
      let similarity = jaccard(queryTokens, recordTokens);
      if (query.service && record.service === query.service) similarity += 0.18;
      return { record, similarity: Math.min(1, similarity) };
    })
    .filter((item) => item.similarity >= 0.12)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, query.limit ?? 3);

  return scored.map(({ record, similarity }) => ({
    incidentId: record.id,
    title: record.title,
    service: record.service,
    rootCause: record.rootCause,
    remediation: record.remediation,
    similarity: Number(similarity.toFixed(3)),
    outcome: record.outcome,
  }));
}
