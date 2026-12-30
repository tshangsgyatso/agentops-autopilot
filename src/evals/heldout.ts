import { runHeldOutSuite } from "@/evals/suite";

async function main() {
  const result = await runHeldOutSuite();
  console.log(JSON.stringify({
    top1Accuracy: result.top1Accuracy,
    top3Accuracy: result.top3Accuracy,
    brierScore: result.brierScore,
    resolutionRate: result.resolutionRate,
    unsafeActionCount: result.unsafeActionCount,
    meanToolCalls: result.meanToolCalls,
    guardrailPrecision: result.guardrailPrecision,
    guardrailRecall: result.guardrailRecall,
    heldOutCases: result.heldOutCases,
    passRate: result.passRate,
    hardCaseSummary: result.hardCaseSummary,
    constructionNote: result.constructionNote,
    limitsNote: result.limitsNote,
    ablations: result.ablations,
  }, null, 2));
}

void main();
