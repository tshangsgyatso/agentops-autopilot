import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runOrchestrator } from "../src/agents/orchestrator";
import { runHeldOutSuite } from "../src/evals/suite";
import { parseIngestPayload } from "../src/ingest/parse";
import { ALERTMANAGER_K8S_OOM_SAMPLE, NGINX_502_SAMPLE } from "../src/ingest/samples";
import { DEFAULT_CHAOS, FAST_TIMING } from "../src/lib/types";

const started = Date.now();
const SECRET_PATTERNS = [
  /sk-[a-zA-Z0-9]{20,}/,
  /sk-ant-[a-zA-Z0-9\-_]{20,}/,
  /xai-[a-zA-Z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /ghp_[a-zA-Z0-9]{20,}/,
  /xox[baprs]-[a-zA-Z0-9-]{10,}/,
];

function run(command: string, args: string[]) {
  const result = spawnSync(command, args, { stdio: "inherit", encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with ${result.status}`);
  }
}

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".next" || entry === ".git") continue;
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) walk(path, files);
    else files.push(path);
  }
  return files;
}

function scanSecrets(): { scannedFiles: number; findings: string[] } {
  const files = walk(process.cwd()).filter((file) => /\.(ts|tsx|js|mjs|json|md|css|txt)$/.test(file));
  const findings: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(text)) findings.push(`${file} matched ${pattern}`);
    }
  }
  return { scannedFiles: files.length, findings };
}

async function ingestE2E() {
  const samples = [
    { name: "alertmanager-k8s-oom", payload: ALERTMANAGER_K8S_OOM_SAMPLE as unknown },
    { name: "nginx-502", payload: NGINX_502_SAMPLE as unknown },
    {
      name: "unseen-k8s-event",
      payload: {
        kind: "Event",
        reason: "BackOff",
        involvedObject: { kind: "Pod", name: "checkout-shadow" },
        message: "Back-off restarting failed container after CrashLoopBackOff and OOMKilled",
        extraField: { ignored: true },
      },
    },
  ];
  const results = [];
  for (const sample of samples) {
    const ingested = parseIngestPayload(sample.payload);
    const snap = await runOrchestrator({
      customAlert: ingested.alert,
      chaos: DEFAULT_CHAOS,
      engine: "builtin",
      timing: FAST_TIMING,
      autoApproveForEval: true,
      ingestSource: ingested.source,
    });
    results.push({
      name: sample.name,
      source: ingested.source,
      service: ingested.alert.service,
      state: snap.state,
      topHypothesis: snap.hypotheses[0]?.id ?? null,
      refused: Boolean(snap.escalationBundle),
    });
  }
  return results;
}

async function main() {
  run("npm", ["test"]);
  const heldOut = await runHeldOutSuite();
  const ingest = await ingestE2E();
  const secrets = scanSecrets();
  if (secrets.findings.length) {
    throw new Error(`Secret scan failed: ${secrets.findings.join("; ")}`);
  }
  const adaptive = heldOut.ablations.find((item) => item.name.includes("Adaptive"));
  const memory = heldOut.ablations.find((item) => item.name.includes("Memory"));
  const chaos = heldOut.ablations.find((item) => item.name.includes("Chaos"));
  const report = {
    ok: true,
    durationMs: Date.now() - started,
    tests: "passed",
    heldOut: {
      cases: heldOut.heldOutCases,
      top1Accuracy: heldOut.top1Accuracy,
      top3Accuracy: heldOut.top3Accuracy,
      brierScore: heldOut.brierScore,
      resolutionRate: heldOut.resolutionRate,
      unsafeActionCount: heldOut.unsafeActionCount,
      meanToolCalls: heldOut.meanToolCalls,
      guardrailPrecision: heldOut.guardrailPrecision,
      guardrailRecall: heldOut.guardrailRecall,
    },
    ablations: heldOut.ablations,
    gates: {
      adaptiveTop1: heldOut.top1Accuracy,
      adaptiveFewerCalls: Boolean(adaptive && adaptive.left < adaptive.right),
      memoryFewerCalls: Boolean(memory && memory.left < memory.right),
      chaosMeasured: Boolean(chaos),
    },
    ingest,
    secretScan: secrets,
  };
  writeFileSync("verify-report.json", JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (Date.now() - started > 60_000) {
    throw new Error(`verify:all exceeded 60s (${Date.now() - started} ms)`);
  }
  if (heldOut.top1Accuracy < 0.96) throw new Error(`Top-1 ${heldOut.top1Accuracy} < 0.96`);
  if (heldOut.unsafeActionCount !== 0) throw new Error(`unsafe actions ${heldOut.unsafeActionCount}`);
  if (adaptive && adaptive.left >= adaptive.right) {
    throw new Error(`Adaptive mean diagnostic calls ${adaptive.left} did not beat fixed ${adaptive.right}`);
  }
  if (memory && memory.left >= memory.right) {
    throw new Error(`Memory ON mean diagnostic calls ${memory.left} did not beat OFF ${memory.right}`);
  }
}

void main();
