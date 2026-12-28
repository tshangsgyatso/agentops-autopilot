import type { ProductionTwin, VerificationResult } from "@/lib/types";

export function runVerifier(twin: ProductionTwin): VerificationResult {
  const checks = twin.health.flatMap((health) => {
    const errorThreshold = 0.03;
    const latencyThreshold = health.service.includes("postgres") ? 1200 : 900;
    return [
      {
        service: health.service,
        metric: "errorRate",
        value: Number(health.errorRate.toFixed(4)),
        threshold: errorThreshold,
        pass: health.errorRate <= errorThreshold,
      },
      {
        service: health.service,
        metric: "p99LatencyMs",
        value: health.p99LatencyMs,
        threshold: latencyThreshold,
        pass: health.p99LatencyMs <= latencyThreshold,
      },
    ];
  });

  const primary = twin.health.find((item) => item.service === twin.alert.service);
  const recovered = Boolean(primary && primary.errorRate <= 0.03 && primary.p99LatencyMs <= 900);
  return {
    recovered,
    checks,
    summary: recovered
      ? `${twin.alert.service} golden signals recovered inside SLO thresholds.`
      : `${twin.alert.service} is still outside SLO after remediation.`,
  };
}
