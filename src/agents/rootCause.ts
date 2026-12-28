import { FAULT_CLASSES, faultDef } from "@/sim/faults";
import type { EvidenceItem, FaultClass, Hypothesis } from "@/lib/types";
import { collectSignals } from "@/agents/signals";

export function scoreHypotheses(
  evidence: EvidenceItem[],
  priors: Record<string, number> = {},
): Hypothesis[] {
  const signals = new Set(collectSignals(evidence));
  const degradedPenalty = evidence.some((item) => item.degraded) ? 0.15 : 0;

  const raw = FAULT_CLASSES.map((fault) => {
    let logOdds = Math.log(0.1) + (priors[fault.id] ?? 0);
    const contributions = fault.signals.map((signal) => {
      const present = signals.has(signal);
      const quality = evidenceQualityFor(evidence, signal);
      const delta = present ? 1.15 * quality : -0.35;
      logOdds += delta;
      return { signal, logOdds: Number(delta.toFixed(3)), present };
    });
    const contradicting = fault.contradictions.filter((signal) => signals.has(signal));
    logOdds -= contradicting.length * 0.9;
    if (fault.signals.length > 0 && fault.signals.every((signal) => signals.has(signal))) logOdds += 1.1;
    logOdds -= degradedPenalty;
    return { fault, logOdds, contributions, contradicting };
  });

  const max = Math.max(...raw.map((item) => item.logOdds));
  const exps = raw.map((item) => Math.exp(item.logOdds - max));
  const sum = exps.reduce((acc, value) => acc + value, 0);

  return raw
    .map((item, index) => {
      const confidence = Number((exps[index] / sum).toFixed(4));
      const cited = evidence.filter((ev) => (ev.signals ?? []).some((signal) => item.fault.signals.includes(signal))).map((ev) => ev.id);
      const contra = evidence.filter((ev) => (ev.signals ?? []).some((signal) => item.contradicting.includes(signal))).map((ev) => ev.id);
      return {
        id: item.fault.id,
        title: item.fault.title,
        confidence,
        rationale: `Posterior ${confidence} from ${item.contributions.filter((c) => c.present).length} supporting signals.`,
        evidenceIds: cited.slice(0, 8),
        contradictingEvidenceIds: contra.slice(0, 4),
        contributions: item.contributions,
      } satisfies Hypothesis;
    })
    .sort((a, b) => b.confidence - a.confidence);
}

export function brierScore(hypotheses: Hypothesis[], truth: FaultClass): number {
  return hypotheses.reduce((sum, hypothesis) => {
    const target = hypothesis.id === truth ? 1 : 0;
    return sum + (hypothesis.confidence - target) ** 2;
  }, 0);
}

function evidenceQualityFor(evidence: EvidenceItem[], signal: string): number {
  const hits = evidence.filter((item) => (item.signals ?? []).includes(signal));
  if (hits.length === 0) return 1;
  return hits.some((item) => !item.degraded) ? 1 : 0.45;
}

export function topFault(hypotheses: Hypothesis[]): FaultClass {
  return hypotheses[0]?.id ?? "unknown";
}

export { faultDef };
