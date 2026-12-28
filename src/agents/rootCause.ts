import type { EvidenceItem, Hypothesis, MemoryHit, TriageResult } from "@/lib/types";

interface Candidate {
  id: string;
  title: string;
  keywords: string[];
  memoryId?: string;
}

const CANDIDATES: Candidate[] = [
  {
    id: "bad_canary_deploy",
    title: "Bad canary deploy introduced a request-path exception",
    keywords: ["canary", "deploy", "undefined", "captureid", "version=2.18", "stable_error_rate"],
    memoryId: "bad_canary_deploy",
  },
  {
    id: "cache_stampede",
    title: "Cache stampede overloaded the primary datastore",
    keywords: ["miss_storm", "hit_rate", "stampede", "pool_exhausted", "ttl", "redis", "connection"],
    memoryId: "cache_stampede",
  },
  {
    id: "dependency_rate_limit",
    title: "Upstream dependency rate-limit cascade amplified by retries",
    keywords: ["429", "retry", "processor", "rate", "too many requests", "amplification"],
    memoryId: "dependency_rate_limit",
  },
  {
    id: "memory_leak_deploy",
    title: "Memory leak introduced by the current service version",
    keywords: ["oom", "heap", "leak", "gc", "session cache", "4.9.0", "restart"],
    memoryId: "memory_leak_deploy",
  },
  {
    id: "unknown_regression",
    title: "Unclassified service regression",
    keywords: ["error", "latency", "timeout"],
  },
];

export function runRootCauseAgent(
  triage: TriageResult,
  evidence: EvidenceItem[],
  memoryHits: MemoryHit[],
): Hypothesis[] {
  const corpus = evidence.map((item) => `${item.summary} ${item.detail}`.toLowerCase()).join(" \n ");

  const hypotheses = CANDIDATES.map((candidate) => {
    const matched = candidate.keywords.filter((keyword) => corpus.includes(keyword.toLowerCase()));
    const cited = evidence
      .filter((item) => candidate.keywords.some((keyword) => `${item.summary} ${item.detail}`.toLowerCase().includes(keyword.toLowerCase())))
      .map((item) => item.id);
    const memoryBoost = memoryHits
      .filter((hit) => hit.rootCause.toLowerCase().includes(candidate.id.split("_")[0] ?? "") || memoryMatches(candidate, hit))
      .reduce((sum, hit) => sum + hit.similarity * 0.25, 0);
    const contradicting = evidence
      .filter((item) => contradicts(candidate.id, `${item.summary} ${item.detail}`.toLowerCase()))
      .map((item) => item.id);

    let confidence = Math.min(0.97, matched.length * 0.14 + memoryBoost + (cited.length > 0 ? 0.12 : 0));
    if (candidate.id === "unknown_regression") confidence = Math.min(confidence, 0.34);
    confidence = Math.max(0.08, confidence - contradicting.length * 0.08);

    return {
      id: candidate.id,
      title: candidate.title,
      confidence: Number(confidence.toFixed(2)),
      rationale: matched.length
        ? `Matched signals: ${matched.join(", ")}. Memory boost ${memoryBoost.toFixed(2)}. Severity context ${triage.severity}.`
        : `Weak keyword match. Kept as residual hypothesis under ${triage.severity}.`,
      evidenceIds: cited.slice(0, 8),
      contradictingEvidenceIds: contradicting.slice(0, 4),
    } satisfies Hypothesis;
  });

  return hypotheses.sort((a, b) => b.confidence - a.confidence);
}

function memoryMatches(candidate: Candidate, hit: MemoryHit): boolean {
  const text = `${hit.title} ${hit.rootCause} ${hit.remediation}`.toLowerCase();
  return candidate.keywords.some((keyword) => text.includes(keyword.toLowerCase()));
}

function contradicts(candidateId: string, text: string): boolean {
  if (candidateId === "bad_canary_deploy" && text.includes("no deploy")) return true;
  if (candidateId === "cache_stampede" && text.includes("canary") && text.includes("5xx")) return true;
  if (candidateId === "dependency_rate_limit" && text.includes("oomkilled")) return true;
  if (candidateId === "memory_leak_deploy" && text.includes("429")) return true;
  return false;
}
