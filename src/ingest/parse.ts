import { sanitizeText } from "@/lib/redact";
import type { AlertPayload } from "@/lib/types";

export interface IngestResult {
  source: "alertmanager" | "pagerduty" | "kubernetes" | "nginx" | "json";
  alert: AlertPayload;
  rawSummary: string;
}

export function parseIngestPayload(input: unknown): IngestResult {
  try {
    if (typeof input === "string") {
      return fromText(input, "json");
    }
    if (Array.isArray(input)) {
      const first = input[0];
      if (first && typeof first === "object") return parseIngestPayload(first);
      return fromText(JSON.stringify(input).slice(0, 800), "json");
    }
    if (!input || typeof input !== "object") {
      return fromText(String(input ?? "empty ingest payload"), "json");
    }
    const body = input as Record<string, unknown>;
    if (Array.isArray(body.alerts) || body.receiver || body.status === "firing" || body.status === "resolved") {
      return fromAlertmanager(body);
    }
    if (body.event || body.messages || body.event_type || (body.payload && typeof body.payload === "object" && !body.alerts)) {
      return fromPagerDuty(body);
    }
    if (body.involvedObject || body.reason || body.kind === "Event" || String(body.message ?? "").includes("OOMKilled") || String(body.reason ?? "").includes("BackOff")) {
      return fromKubernetes(body);
    }
    if (looksLikeNginx(body)) {
      return fromNginx(body);
    }
    return fromGeneric(body);
  } catch {
    return fromText(typeof input === "string" ? input : JSON.stringify(input ?? {}).slice(0, 800), "json");
  }
}

function fromAlertmanager(body: Record<string, unknown>): IngestResult {
  const alerts = Array.isArray(body.alerts) ? body.alerts : [body];
  const first = (alerts[0] ?? {}) as Record<string, unknown>;
  const labels = asRecord(first.labels);
  const annotations = asRecord(first.annotations);
  const service = pick(labels.service, labels.job, labels.pod, labels.deployment, labels.container, "alertmanager-service");
  const title = pick(labels.alertname, annotations.summary, "Alertmanager incident");
  const summary = pick(annotations.description, annotations.summary, first.status, `${title} on ${service}`);
  return {
    source: "alertmanager",
    alert: alertOf(title, service, summary, labels),
    rawSummary: summary,
  };
}

function fromPagerDuty(body: Record<string, unknown>): IngestResult {
  const event = asRecord(body.event ?? body);
  const data = asRecord(event.data ?? event.payload ?? body.payload ?? body);
  const serviceObj = asRecord(data.service);
  const title = pick(data.title, event.event_type, "PagerDuty incident");
  const service = pick(serviceObj.summary, serviceObj.name, data.service, "pagerduty-service");
  const details = asRecord(data.body).details ?? data.custom_details ?? data.description ?? title;
  const summary = typeof details === "string" ? details : JSON.stringify(details).slice(0, 800);
  return {
    source: "pagerduty",
    alert: alertOf(title, service, summary),
    rawSummary: summary,
  };
}

function fromKubernetes(body: Record<string, unknown>): IngestResult {
  const involved = asRecord(body.involvedObject);
  const service = pick(involved.name, body.service, body.pod, "k8s-workload");
  const reason = pick(body.reason, "Kubernetes event");
  const message = pick(body.message, body.note, reason);
  return {
    source: "kubernetes",
    alert: alertOf(`${reason} on ${service}`, service, message),
    rawSummary: message,
  };
}

function fromNginx(body: Record<string, unknown>): IngestResult {
  const service = pick(body.service, body.upstream, body.host, "nginx-edge");
  const summary = pick(body.log, body.message, body.error, JSON.stringify(body).slice(0, 800));
  return {
    source: "nginx",
    alert: alertOf(`Nginx upstream failure on ${service}`, service, summary),
    rawSummary: summary,
  };
}

function fromGeneric(body: Record<string, unknown>): IngestResult {
  const service = pick(body.service, body.serviceName, body.app, body.job, "ingested-service");
  const title = pick(body.title, body.alert, body.alertname, body.name, "Ingested alert");
  const summary = pick(body.summary, body.description, body.message, body.log, JSON.stringify(body).slice(0, 800));
  return {
    source: "json",
    alert: alertOf(title, service, summary),
    rawSummary: summary,
  };
}

function fromText(text: string, source: IngestResult["source"]): IngestResult {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return parseIngestPayload(JSON.parse(trimmed) as unknown);
    } catch {
      // Fall through to raw log handling.
    }
  }
  const nginx = /502|upstream timed out|connect\(\) failed/i.test(trimmed);
  const serviceMatch = trimmed.match(/\b([a-z0-9-]+(?:api|svc|service|proxy|gateway))\b/i);
  const service = serviceMatch?.[1] ?? (nginx ? "nginx-edge" : "ingested-service");
  return {
    source: nginx ? "nginx" : source,
    alert: alertOf(nginx ? `Nginx upstream failure on ${service}` : `Ingested log for ${service}`, service, trimmed.slice(0, 800)),
    rawSummary: trimmed.slice(0, 800),
  };
}

function looksLikeNginx(body: Record<string, unknown>): boolean {
  const blob = JSON.stringify(body).toLowerCase();
  return blob.includes("nginx") || blob.includes("upstream timed out") || blob.includes(" 502");
}

function alertOf(title: string, service: string, summary: string, labels?: Record<string, unknown>): AlertPayload {
  return {
    title: sanitizeText(title, 160) || "Ingested alert",
    service: sanitizeText(service, 80) || "ingested-service",
    summary: sanitizeText(summary, 800) || "No summary provided",
    labels: labels
      ? Object.fromEntries(Object.entries(labels).slice(0, 12).map(([key, value]) => [sanitizeText(key, 40), sanitizeText(value, 80)]))
      : { simulated: "true" },
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function pick(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number") return String(value);
  }
  return "";
}
