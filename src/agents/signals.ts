import type { EvidenceItem, ToolCallRecord } from "@/lib/types";

export function evidenceFromCall(call: ToolCallRecord, ids: { next: (kind: string) => string }): EvidenceItem[] {
  const degraded = call.degraded || Boolean((call.output as { degraded?: boolean } | null)?.degraded);
  const quality = degraded ? 0.35 : 1;
  if (!call.ok) {
    return [{
      id: ids.next("ev"),
      source: call.tool,
      summary: `${call.tool} failed`,
      detail: call.error ?? "tool failed",
      weight: 0.1,
      degraded: true,
    }];
  }

  const output = (call.output ?? {}) as Record<string, unknown>;
  const text = JSON.stringify(output).toLowerCase();
  const signals = detectSignals(text, output, call.tool);

  return [{
    id: ids.next("ev"),
    source: call.tool,
    summary: `${call.tool} ${degraded ? "degraded " : ""}evidence`,
    detail: text.slice(0, 1200),
    weight: 0.55 * quality,
    degraded,
    signals,
  }];
}

export function detectSignals(text: string, output?: Record<string, unknown>, tool?: string): string[] {
  const signals = new Set<string>();
  const lines = logLines(output);
  const logText = lines.map((line) => `${line.signature} ${line.message}`).join(" ").toLowerCase() || (tool === "query_logs" ? text : "");

  if (/canary/.test(logText) && /error|diverged/.test(logText)) signals.add("canary_split");
  if (/exception|unhandled/.test(logText)) signals.add("exception_signature");
  if (/oom|heap growth|gc pause/.test(logText)) {
    signals.add("heap_growth");
    signals.add("gc_pressure");
  }
  if (/oomkilled|oom kill/.test(logText)) signals.add("oom_restart");
  if (/cache hit rate collapsed|miss storm/.test(logText)) signals.add("cache_hit_collapse");
  if (/miss storm/.test(logText)) signals.add("miss_storm_log");
  if (/http 429|too many requests/.test(logText)) signals.add("http_429");
  if (/retry amplification/.test(logText)) signals.add("retry_amplification");
  if (/lock wait|lock contention/.test(logText)) signals.add("lock_wait_log");
  if (/queue depth|consumer lag/.test(logText)) {
    signals.add("queue_depth_high");
    signals.add("consumer_lag_log");
  }
  if (/disk exhaustion|disk saturation|write error/.test(logText)) {
    signals.add("disk_high");
    signals.add("write_error_log");
  }
  if (/certificate|tls/.test(logText)) signals.add("cert_failure");
  if (/dns resolution/.test(logText)) signals.add("dns_failure");
  if (/traffic surge|throughput surge/.test(logText)) signals.add("throughput_surge");
  if (/config drift|required key missing/.test(logText)) signals.add("config_error_log");
  if (/worker saturation/.test(logText)) signals.add("worker_saturation");
  if (/connection pool|datastore/.test(logText)) signals.add("db_saturation");
  if (/429|certificate|dns|lock wait/.test(logText)) signals.add("dependency_errors");

  const metrics = metricRows(output);
  for (const metric of metrics) {
    if (metric.name === "cache_hit_rate" && metric.value < 0.4) signals.add("cache_hit_collapse");
    if (metric.name === "http_429_rate" && metric.value > 0.05) signals.add("http_429");
    if (metric.name === "queue_depth" && metric.value > 1000) signals.add("queue_depth_high");
    if (metric.name === "disk" && metric.value > 0.85) signals.add("disk_high");
    if (metric.name === "memory" && metric.value > 0.85) signals.add("heap_growth");
    if (metric.name === "error_rate" && metric.value > 0.03) signals.add("error_spike");
    if (metric.name === "p99_latency_ms" && metric.value > 500) signals.add("p99_spike");
    if (metric.name === "saturation" && metric.value > 0.8) signals.add("saturation_high");
    if (metric.name === "throughput" && metric.value > metric.baseline * 1.8) signals.add("throughput_surge");
    if ((metric.name === "saturation" || metric.name === "cpu") && metric.value > 0.8 && /db|postgres/.test(metric.service)) {
      signals.add("db_saturation");
    }
  }

  const deploys = Array.isArray(output?.deploys) ? output?.deploys as Array<{ deployedAt: string }> : [];
  if (deploys.length > 0) signals.add("deploy_seen");
  return [...signals];
}

export function collectSignals(evidence: EvidenceItem[]): string[] {
  return [...new Set(evidence.flatMap((item) => item.signals ?? []))];
}

function logLines(output?: Record<string, unknown>): Array<{ signature: string; message: string }> {
  if (!output) return [];
  if (Array.isArray(output.lines)) return output.lines as Array<{ signature: string; message: string }>;
  const nested = output.logs as { lines?: Array<{ signature: string; message: string }> } | undefined;
  return Array.isArray(nested?.lines) ? nested.lines : [];
}

function metricRows(output?: Record<string, unknown>): Array<{ name: string; service: string; value: number; baseline: number }> {
  if (!output) return [];
  if (Array.isArray(output.metrics)) return output.metrics as Array<{ name: string; service: string; value: number; baseline: number }>;
  const nested = output.metrics as { metrics?: Array<{ name: string; service: string; value: number; baseline: number }> } | undefined;
  return Array.isArray(nested?.metrics) ? nested.metrics : [];
}
