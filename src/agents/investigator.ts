import { collectSignals, evidenceFromCall } from "@/agents/signals";
import { scoreHypotheses } from "@/agents/rootCause";
import { FAULT_CLASSES } from "@/sim/faults";
import type {
  EvidenceItem,
  Hypothesis,
  MemoryHit,
  MemoryRecord,
  ToolCallRecord,
  ToolName,
  TopologyNode,
  TriageResult,
} from "@/lib/types";
import { IdFactory } from "@/lib/prng";
import { memoryPriors, searchMemory } from "@/memory/session";
import type { ToolExecutor } from "@/tools/executor";

export interface InvestigationResult {
  toolCalls: ToolCallRecord[];
  evidence: EvidenceItem[];
  memoryHits: MemoryHit[];
  signals: string[];
  topology: TopologyNode[];
  deploys: Array<{ service: string; version: string; previousVersion: string; deployedAt: string }>;
  clockIso: string;
}

interface CandidateCall {
  tool: ToolName;
  args: Record<string, string | number>;
  reason: string;
  expectedSignals: string[];
}

export async function runInvestigator(options: {
  triage: TriageResult;
  alertService: string;
  alertText: string;
  executor: ToolExecutor;
  memory: MemoryRecord[];
  ids: IdFactory;
  mode: "adaptive" | "fixed";
  clockIso?: string;
}): Promise<InvestigationResult> {
  const toolCalls: ToolCallRecord[] = [];
  const evidence: EvidenceItem[] = [];
  let topology: TopologyNode[] = [];
  let deploys: InvestigationResult["deploys"] = [];
  let clockIso = options.clockIso ?? "";

  const memoryHits = searchMemory(options.memory, { service: options.alertService, text: options.alertText, limit: 3 });
  const priorFor = () => memoryPriors(options.memory, collectSignals(evidence).join("|") || options.alertText);
  const memoryCall = await options.executor.execute(
    "search_incident_memory",
    { service: options.alertService, text: options.alertText, limit: 3 },
    memoryHits[0]
      ? `Memory prior favors ${memoryHits[0].faultClass}; searching similar incidents first`
      : "No strong memory prior; still consulting incident memory",
  );
  toolCalls.push(memoryCall);
  evidence.push(...evidenceFromCall(memoryCall, options.ids));

  if (options.mode === "fixed") {
    const fixed: Array<{ tool: ToolName; args: Record<string, string | number>; reason: string }> = [
      { tool: "query_metrics", args: { service: options.alertService }, reason: "Fixed baseline metrics" },
      { tool: "query_logs", args: { service: options.alertService, limit: 20 }, reason: "Fixed baseline logs" },
      { tool: "get_recent_deploys", args: { service: options.alertService, windowMinutes: 360 }, reason: "Fixed baseline deploys" },
      { tool: "inspect_service_topology", args: { service: options.alertService }, reason: "Fixed baseline topology" },
    ];
    for (const step of fixed) {
      const call = await options.executor.execute(step.tool, step.args, step.reason);
      toolCalls.push(call);
      evidence.push(...evidenceFromCall(call, options.ids));
      absorb(call);
    }
    const dep = topology.find((node) => node.service === options.alertService)?.dependsOn[0];
    const extras: Array<{ tool: ToolName; args: Record<string, string | number>; reason: string }> = [];
    if (dep) {
      extras.push(
        { tool: "query_logs", args: { service: dep, limit: 20 }, reason: "Fixed sweep of dependency logs" },
        { tool: "query_metrics", args: { service: dep }, reason: "Fixed sweep of dependency metrics" },
      );
    }
    extras.push(
      { tool: "query_logs", args: { service: `${options.alertService}-edge`, limit: 10 }, reason: "Fixed sweep of caller logs" },
      { tool: "query_metrics", args: { service: `${options.alertService}-sidecar` }, reason: "Fixed sweep of sidecar metrics" },
    );
    for (const step of extras) {
      const call = await options.executor.execute(step.tool, step.args, step.reason);
      toolCalls.push(call);
      evidence.push(...evidenceFromCall(call, options.ids));
      absorb(call);
    }
    refineDeploySignal(evidence, toolCalls, clockIso);
    return { toolCalls, evidence, memoryHits, signals: collectSignals(evidence), topology, deploys, clockIso };
  }

  const memoryLead = memoryHits.find((hit) => hit.outcome === "resolved" && hit.similarity >= 0.12);
  const initial: CandidateCall[] = [
    {
      tool: "query_metrics",
      args: { service: options.alertService },
      reason: "Initial golden-signal metrics before adaptive search",
      expectedSignals: ["error_spike", "p99_spike", "saturation_high"],
    },
    {
      tool: "inspect_service_topology",
      args: { service: options.alertService },
      reason: "Initial topology so later calls can walk dependencies",
      expectedSignals: [],
    },
  ];
  if (memoryLead) {
    const guided = memoryGuidedCall(memoryLead.faultClass, options.alertService, topology);
    if (guided) initial.push(guided);
    initial.push({
      tool: "query_logs",
      args: { service: options.alertService, limit: 20 },
      reason: "Confirm the memory-guided hypothesis with alert-service logs",
      expectedSignals: ["exception_signature", "oom_restart", "miss_storm_log", "config_error_log"],
    });
  } else {
    initial.push(
      {
        tool: "query_logs",
        args: { service: options.alertService, limit: 20 },
        reason: "Alert-service logs carry the highest-gain signatures after metrics and topology",
        expectedSignals: ["exception_signature", "oom_restart", "miss_storm_log", "config_error_log"],
      },
      {
        tool: "get_recent_deploys",
        args: { service: options.alertService, windowMinutes: 360 },
        reason: "No memory prior; deploy-to-onset timing is the next baseline read",
        expectedSignals: ["deploy_recent", "no_recent_deploy"],
      },
    );
  }
  for (const step of initial) {
    if (alreadyCalled(toolCalls, step.tool, String(step.args.service ?? ""))) continue;
    const call = await options.executor.execute(step.tool, step.args, step.reason);
    toolCalls.push(call);
    evidence.push(...evidenceFromCall(call, options.ids));
    absorb(call);
    refineDeploySignal(evidence, toolCalls, clockIso);
    if (shouldStop(scoreHypotheses(evidence, priorFor()), memoryLead)) {
      return { toolCalls, evidence, memoryHits, signals: collectSignals(evidence), topology, deploys, clockIso };
    }
  }

  const budget = 9;
  while (toolCalls.length < budget) {
    refineDeploySignal(evidence, toolCalls, clockIso);
    const ranked = scoreHypotheses(evidence, priorFor());
    if (shouldStop(ranked, memoryLead)) break;
    const next = chooseByInformationGain({
      alertService: options.alertService,
      topology,
      toolCalls,
      evidence,
      priors: priorFor(),
    });
    if (!next) break;
    const call = await options.executor.execute(next.tool, next.args, next.reason);
    toolCalls.push(call);
    evidence.push(...evidenceFromCall(call, options.ids));
    absorb(call);
    if (call.partial || call.degraded) {
      const complement = next.tool === "query_logs" ? "query_metrics" : next.tool === "query_metrics" ? "query_logs" : null;
      if (complement && toolCalls.length < budget) {
        const follow = await options.executor.execute(
          complement,
          { service: String(next.args.service ?? options.alertService) },
          "Complementary read after degraded or partial telemetry",
        );
        toolCalls.push(follow);
        evidence.push(...evidenceFromCall(follow, options.ids));
        absorb(follow);
      }
    }
  }

  refineDeploySignal(evidence, toolCalls, clockIso);
  return { toolCalls, evidence, memoryHits, signals: collectSignals(evidence), topology, deploys, clockIso };

  function absorb(call: ToolCallRecord) {
    if (call.tool === "inspect_service_topology") {
      const output = call.output as { nodes?: TopologyNode[]; clockIso?: string } | null;
      if (Array.isArray(output?.nodes)) topology = output.nodes;
      if (output?.clockIso) clockIso = output.clockIso;
    }
    if (call.tool === "get_recent_deploys") {
      const output = call.output as { deploys?: InvestigationResult["deploys"] } | null;
      if (Array.isArray(output?.deploys)) deploys = output.deploys;
    }
  }
}

function memoryGuidedCall(
  faultClass: string,
  alertService: string,
  topology: TopologyNode[],
): CandidateCall | null {
  const dep = topology.find((node) => node.service === alertService)?.dependsOn[0];
  if (faultClass === "bad_deploy" || faultClass === "memory_leak" || faultClass === "config_drift") {
    return {
      tool: "get_recent_deploys",
      args: { service: alertService, windowMinutes: 360 },
      reason: `Memory prior ${faultClass} makes deploy-to-onset timing the highest-gain first targeted call`,
      expectedSignals: ["deploy_recent"],
    };
  }
  if (faultClass === "cache_stampede") {
    const cache = topology.find((node) => node.service.endsWith("-cache"))?.service ?? `${alertService}-cache`;
    return {
      tool: "query_metrics",
      args: { service: cache },
      reason: `Memory prior cache_stampede targets cache hit-rate on ${cache}`,
      expectedSignals: ["cache_hit_collapse"],
    };
  }
  if ((faultClass === "dependency_rate_limit" || faultClass === "cert_or_dns_failure") && dep) {
    return {
      tool: "query_logs",
      args: { service: dep, limit: 10 },
      reason: `Memory prior ${faultClass} walks dependency ${dep} first`,
      expectedSignals: faultClass === "dependency_rate_limit" ? ["http_429"] : ["cert_failure", "dns_failure"],
    };
  }
  return {
    tool: "query_logs",
    args: { service: alertService, limit: 20 },
    reason: `Memory prior ${faultClass} targets log signatures on ${alertService}`,
    expectedSignals: [],
  };
}

function chooseByInformationGain(input: {
  alertService: string;
  topology: TopologyNode[];
  toolCalls: ToolCallRecord[];
  evidence: EvidenceItem[];
  priors: Record<string, number>;
}): CandidateCall | null {
  const ranked = scoreHypotheses(input.evidence, input.priors);
  const currentEntropy = entropy(ranked);
  const candidates = enumerateCandidates(input.alertService, input.topology, input.toolCalls);
  let best: { call: CandidateCall; gain: number } | null = null;
  for (const candidate of candidates) {
    const gain = expectedInformationGain(ranked, candidate, currentEntropy);
    const rankedGain = gain + (String(candidate.args.service ?? "") === input.alertService ? 0.05 : 0);
    if (!best || rankedGain > best.gain) best = { call: candidate, gain: rankedGain };
  }
  if (!best) return null;
  return {
    ...best.call,
    reason: `${best.call.reason}; expected information gain ${best.gain.toFixed(3)} bits`,
  };
}

function enumerateCandidates(alertService: string, topology: TopologyNode[], toolCalls: ToolCallRecord[]): CandidateCall[] {
  const services = topology.length ? topology.map((node) => node.service) : [alertService];
  const root = topology.find((node) => node.service === alertService);
  const ordered = [
    alertService,
    ...(root?.dependsOn ?? []),
    ...topology.filter((node) => node.dependsOn.includes(alertService)).map((node) => node.service),
    ...services,
  ];
  const unique = [...new Set(ordered)];
  const candidates: CandidateCall[] = [];
  if (!alreadyCalled(toolCalls, "get_recent_deploys", alertService)) {
    candidates.push({
      tool: "get_recent_deploys",
      args: { service: alertService, windowMinutes: 360 },
      reason: "Deploy-to-onset timing separates change faults from load faults",
      expectedSignals: ["deploy_recent", "no_recent_deploy"],
    });
  }
  for (const service of unique) {
    if (!alreadyCalled(toolCalls, "query_logs", service)) {
      candidates.push({
        tool: "query_logs",
        args: { service, limit: 20 },
        reason: `Logs on ${service} can confirm or contradict leading fault signatures`,
        expectedSignals: signalsForTool("query_logs", service, alertService),
      });
    }
    if (!alreadyCalled(toolCalls, "query_metrics", service)) {
      candidates.push({
        tool: "query_metrics",
        args: { service },
        reason: `Metrics on ${service} measure direction and magnitude of golden signals`,
        expectedSignals: signalsForTool("query_metrics", service, alertService),
      });
    }
  }
  return candidates;
}

function signalsForTool(tool: ToolName, service: string, alertService: string): string[] {
  if (tool === "query_logs") {
    if (service.endsWith("-cache")) return ["miss_storm_log", "cache_hit_collapse"];
    if (service !== alertService) return ["http_429", "cert_failure", "dns_failure", "lock_wait_log", "dependency_errors"];
    return ["exception_signature", "oom_restart", "retry_amplification", "consumer_lag_log", "write_error_log", "config_error_log", "canary_split"];
  }
  if (service.endsWith("-cache")) return ["cache_hit_collapse"];
  if (service !== alertService) return ["db_saturation", "http_429", "dependency_errors"];
  return ["error_spike", "p99_spike", "heap_growth", "disk_high", "queue_depth_high", "throughput_surge", "saturation_high"];
}

function expectedInformationGain(ranked: Hypothesis[], candidate: CandidateCall, currentEntropy: number): number {
  const pSupport = ranked.reduce((sum, hypothesis) => {
    const def = FAULT_CLASSES.find((item) => item.id === hypothesis.id);
    const overlap = candidate.expectedSignals.filter((signal) => def?.signals.includes(signal)).length;
    return sum + hypothesis.confidence * (overlap > 0 ? 0.75 : 0.2);
  }, 0);
  const support = perturb(ranked, candidate.expectedSignals, true);
  const contradict = perturb(ranked, candidate.expectedSignals, false);
  const expected = pSupport * entropy(support) + (1 - pSupport) * entropy(contradict);
  return Math.max(0, currentEntropy - expected);
}

function perturb(ranked: Hypothesis[], signals: string[], present: boolean): Hypothesis[] {
  const next = ranked.map((hypothesis) => {
    const def = FAULT_CLASSES.find((item) => item.id === hypothesis.id);
    const overlap = signals.filter((signal) => def?.signals.includes(signal)).length;
    const contra = signals.filter((signal) => def?.contradictions.includes(signal)).length;
    const delta = present ? overlap * 0.35 - contra * 0.25 : -overlap * 0.2;
    return { ...hypothesis, confidence: Math.max(0.001, hypothesis.confidence + delta) };
  });
  const sum = next.reduce((acc, item) => acc + item.confidence, 0);
  return next.map((item) => ({ ...item, confidence: item.confidence / sum }));
}

function entropy(ranked: Hypothesis[]): number {
  return ranked.reduce((sum, item) => {
    const p = Math.max(item.confidence, 1e-9);
    return sum - p * Math.log2(p);
  }, 0);
}

function shouldStop(
  ranked: Hypothesis[],
  memoryLead: MemoryHit | undefined,
): boolean {
  const top = ranked[0]?.confidence ?? 0;
  const second = ranked[1]?.confidence ?? 0;
  const margin = top - second;
  if (top >= 0.92 && margin >= 0.7) return true;
  if (memoryLead && ranked[0]?.id === memoryLead.faultClass && top >= 0.86 && margin >= 0.55) return true;
  return false;
}

function alreadyCalled(toolCalls: ToolCallRecord[], tool: ToolName, service: string): boolean {
  return toolCalls.some((call) => call.tool === tool && (!service || call.args.service === service));
}

function refineDeploySignal(evidence: EvidenceItem[], calls: ToolCallRecord[], clockIso: string) {
  const deployCall = calls.find((call) => call.tool === "get_recent_deploys" && call.ok);
  if (!deployCall || !clockIso) return;
  const deploys = ((deployCall.output as { deploys?: Array<{ deployedAt: string; service: string }> })?.deploys ?? []);
  const clock = Date.parse(clockIso);
  const recent = deploys.some((deploy) => clock - Date.parse(deploy.deployedAt) <= 30 * 60_000);
  const target = evidence.find((item) => item.source === "get_recent_deploys");
  if (!target) return;
  const signals = new Set(target.signals ?? []);
  if (recent) signals.add("deploy_recent");
  else signals.add("no_recent_deploy");
  target.signals = [...signals];
}
