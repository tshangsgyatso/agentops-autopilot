import type { AlertPayload, ProductionTwin } from "@/lib/types";
import { authMemoryLeakScenario } from "@/scenarios/authMemoryLeak";
import { checkoutCanaryScenario } from "@/scenarios/checkoutCanary";
import { buildCustomTwin } from "@/scenarios/custom";
import { payment429Scenario } from "@/scenarios/payment429";
import { redisStampedeScenario } from "@/scenarios/redisStampede";
import type { ScenarioDefinition } from "@/scenarios/types";

export const SCENARIOS: ScenarioDefinition[] = [
  checkoutCanaryScenario,
  redisStampedeScenario,
  payment429Scenario,
  authMemoryLeakScenario,
];

export function getScenario(id: string): ScenarioDefinition | undefined {
  return SCENARIOS.find((scenario) => scenario.id === id);
}

export function listScenarioSummaries() {
  return SCENARIOS.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    service: scenario.service,
    severityHint: scenario.severityHint,
    blurb: scenario.blurb,
    alert: scenario.alert,
  }));
}

export function resolveTwin(scenarioId: string | undefined, customAlert?: AlertPayload): {
  scenarioId: string;
  title: string;
  twin: ProductionTwin;
} {
  if (customAlert) {
    return {
      scenarioId: "custom",
      title: customAlert.title || "Custom incident",
      twin: buildCustomTwin(customAlert),
    };
  }
  const scenario = getScenario(scenarioId ?? "");
  if (!scenario) {
    throw new Error(`Unknown scenario: ${scenarioId ?? "(missing)"}`);
  }
  return { scenarioId: scenario.id, title: scenario.title, twin: scenario.buildTwin() };
}

export function cloneTwin(twin: ProductionTwin): ProductionTwin {
  return structuredClone(twin);
}
