import { runOrchestrator } from "@/agents/orchestrator";
import type { ApprovalRecord, RemediationStep, RunRequest, RunSnapshot } from "@/lib/types";

interface LiveRun {
  snapshot: RunSnapshot;
  listeners: Set<(snapshot: RunSnapshot) => void>;
  resolveApproval?: (records: ApprovalRecord[]) => void;
  pending: RemediationStep[];
}

const globalRuns = globalThis as unknown as {
  __agentopsRuns?: Map<string, LiveRun>;
  __agentopsActive?: number;
};

function runs(): Map<string, LiveRun> {
  if (!globalRuns.__agentopsRuns) globalRuns.__agentopsRuns = new Map();
  return globalRuns.__agentopsRuns;
}

export function activeRunCount(): number {
  return globalRuns.__agentopsActive ?? 0;
}

export function getRun(id: string): RunSnapshot | undefined {
  const live = runs().get(id);
  return live ? structuredClone(live.snapshot) : undefined;
}

export function subscribeRun(id: string, listener: (snapshot: RunSnapshot) => void): () => void {
  const live = runs().get(id);
  if (!live) return () => undefined;
  live.listeners.add(listener);
  listener(structuredClone(live.snapshot));
  return () => live.listeners.delete(listener);
}

export function decideRun(
  id: string,
  decisions: Array<{ stepId: string; decision: "approve" | "reject"; note?: string }>,
  actor = "operator",
): RunSnapshot {
  const live = runs().get(id);
  if (!live) throw new Error("Run not found");
  if (live.snapshot.state !== "AWAITING_APPROVAL" || !live.resolveApproval) {
    throw new Error("Run is not waiting for approval");
  }
  const records: ApprovalRecord[] = live.pending.map((step) => {
    const match = decisions.find((item) => item.stepId === step.id);
    return {
      stepId: step.id,
      decision: match?.decision ?? "reject",
      actor,
      note: match?.note?.slice(0, 280) ?? "",
      at: new Date().toISOString(),
    };
  });
  live.resolveApproval(records);
  live.resolveApproval = undefined;
  return structuredClone(live.snapshot);
}

export async function launchRun(request: RunRequest): Promise<RunSnapshot> {
  if ((globalRuns.__agentopsActive ?? 0) >= 6) {
    throw new Error("Too many concurrent incident runs. Retry shortly.");
  }
  globalRuns.__agentopsActive = (globalRuns.__agentopsActive ?? 0) + 1;

  let live: LiveRun | undefined;
  let resolveReady: ((snapshot: RunSnapshot) => void) | undefined;
  let rejectReady: ((error: Error) => void) | undefined;
  const ready = new Promise<RunSnapshot>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  void runOrchestrator(request, {
    onUpdate: (next) => {
      if (!live) {
        live = { snapshot: next, listeners: new Set(), pending: next.pendingApprovals };
        runs().set(next.id, live);
        resolveReady?.(structuredClone(next));
      } else {
        live.snapshot = next;
        live.pending = next.pendingApprovals;
      }
      pruneRuns();
      for (const listener of live.listeners) listener(structuredClone(next));
    },
    waitForApproval: (pending) =>
      new Promise<ApprovalRecord[]>((resolve) => {
        if (!live) {
          resolve([]);
          return;
        }
        live.pending = pending;
        live.resolveApproval = resolve;
      }),
  })
    .then((snapshot) => {
      if (live) {
        live.snapshot = snapshot;
        for (const listener of live.listeners) listener(structuredClone(snapshot));
      } else {
        resolveReady?.(snapshot);
      }
    })
    .catch((error: unknown) => {
      rejectReady?.(error instanceof Error ? error : new Error(String(error)));
    })
    .finally(() => {
      globalRuns.__agentopsActive = Math.max(0, (globalRuns.__agentopsActive ?? 1) - 1);
    });

  return ready;
}

export async function startRunAndWaitUntilSettled(request: RunRequest): Promise<RunSnapshot> {
  const initial = await launchRun(request);
  const started = Date.now();
  while (Date.now() - started < 30_000) {
    const current = getRun(initial.id);
    if (current && ["RESOLVED", "ESCALATED", "FAILED"].includes(current.state)) return current;
    if (current?.state === "AWAITING_APPROVAL" && request.autoApproveForEval) {
      decideRun(
        current.id,
        current.pendingApprovals.map((step) => ({ stepId: step.id, decision: "approve" as const })),
        "eval-harness",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Run did not settle in time");
}

function pruneRuns(): void {
  const map = runs();
  if (map.size <= 40) return;
  const ordered = [...map.entries()].sort((a, b) => a[1].snapshot.createdAt.localeCompare(b[1].snapshot.createdAt));
  for (const [id, live] of ordered) {
    if (map.size <= 30) break;
    if (live.snapshot.state === "AWAITING_APPROVAL") continue;
    map.delete(id);
  }
}

export function resetRunsForTests(): void {
  runs().clear();
  globalRuns.__agentopsActive = 0;
}
