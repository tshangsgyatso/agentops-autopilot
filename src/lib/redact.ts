const SECRET_KEYS = /^(api[_-]?key|authorization|token|secret|password|byok)$/i;

export function redactSecrets(value: unknown): unknown {
  if (typeof value === "string") {
    if (value.startsWith("sk-") || value.startsWith("sk-ant-")) return "[redacted]";
    return value;
  }
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      out[key] = SECRET_KEYS.test(key) ? "[redacted]" : redactSecrets(nested);
    }
    return out;
  }
  return value;
}

export function sanitizeText(input: unknown, max: number): string {
  if (typeof input !== "string") return "";
  return input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, max);
}
