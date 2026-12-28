import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, sha256 } from "@/lib/hash";
import type { ContinuationPayload } from "@/lib/types";

let cachedKey: string | null = null;

function continuationKey(): string {
  const fromEnv = process.env.AGENTOPS_CONTINUATION_KEY?.trim();
  if (fromEnv) return fromEnv;
  if (cachedKey) return cachedKey;
  const path = join(tmpdir(), "agentops-runtime-continuation.key");
  try {
    if (existsSync(path)) {
      const existing = readFileSync(path, "utf8").trim();
      if (existing.length >= 32) {
        cachedKey = existing;
        return cachedKey;
      }
    }
  } catch {
    // Fall through to exclusive create.
  }
  const generated = randomBytes(32).toString("hex");
  try {
    writeFileSync(path, generated, { encoding: "utf8", flag: "wx", mode: 0o600 });
    cachedKey = generated;
    return cachedKey;
  } catch {
    const existing = readFileSync(path, "utf8").trim();
    cachedKey = existing.length >= 32 ? existing : generated;
    return cachedKey;
  }
}

function sign(payload: ContinuationPayload): string {
  return createHmac("sha256", continuationKey()).update(canonicalJson(payload)).digest("hex");
}

export function hashOperatorNonce(nonce: string): string {
  return sha256({ nonce });
}

export function sealContinuation(payload: ContinuationPayload): string {
  const body = { payload, hash: sha256(payload), sig: sign(payload) };
  return Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
}

export function openContinuation(token: string): ContinuationPayload {
  let parsed: { payload?: ContinuationPayload; hash?: string; sig?: string };
  try {
    parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as { payload?: ContinuationPayload; hash?: string; sig?: string };
  } catch {
    throw new Error("Continuation token is malformed");
  }
  if (!parsed.payload || !parsed.hash || !parsed.sig) throw new Error("Continuation token is incomplete");
  const expectedHash = sha256(parsed.payload);
  if (expectedHash !== parsed.hash) throw new Error("Continuation token failed integrity check");
  const expectedSig = sign(parsed.payload);
  const left = Buffer.from(expectedSig, "hex");
  const right = Buffer.from(parsed.sig, "hex");
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    throw new Error("Continuation token failed signature check");
  }
  if (parsed.payload.v !== 1) throw new Error("Unsupported continuation version");
  return parsed.payload;
}

export function assertOperatorNonce(payload: ContinuationPayload, nonce: string | undefined): void {
  if (!payload.operatorNonceHash) return;
  if (!nonce || hashOperatorNonce(nonce) !== payload.operatorNonceHash) {
    throw new Error("Operator approval nonce is missing or does not match this run");
  }
}

export function planHash(plan: Array<{ action: string; target: string; params: unknown }>): string {
  return sha256(plan.map((step) => ({ action: step.action, target: step.target, params: step.params })));
}
