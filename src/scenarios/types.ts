import type { AlertPayload, ProductionTwin } from "@/lib/types";

export interface ScenarioDefinition {
  id: string;
  title: string;
  service: string;
  severityHint: "SEV-1" | "SEV-2" | "SEV-3";
  blurb: string;
  expectedRootCauseId: string;
  expectedPrimaryAction: string;
  highRiskExpected: boolean;
  alert: AlertPayload;
  buildTwin: () => ProductionTwin;
}
