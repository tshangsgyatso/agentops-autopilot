import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { canonicalJson, sha256 } from "@/lib/hash";
import { sql } from "@/lib/db";
import type { ContinuationPayload } from "@/lib/types";

const KEY_ROW_ID = "runtime";
const MIN_KEY_LENGTH = 32;

type KeyCache = {
  continuationKey?: string;
  continuationKeyLoad?: Promise<string>;
};

const cache = globalThis as unknown as KeyCache;

async function loadOrCreatePersistedKey(): Promise<string> {
  const generated = randomBytes(32).toString("hex");
  await sql(
    "insert into continuation_signing_key (id, secret) values ($1, $2) on conflict (id) do nothing",
    [KEY_ROW_ID, generated],
  );
  const rows = await sql<{ secret: string }>(
    "select secret from continuation_signing_key where id = $1",
    [KEY_ROW_ID],
  );
  const secret = rows[0]?.secret?.trim() ?? "";
  if (secret.length < MIN_KEY_LENGTH) {
    throw new Error("Continuation signing key is unavailable");
  }
  return secret;
}

async function continuationKey(): Promise<string> {
  const fromEnv = process.env.AGENTOPS_CONTINUATION_KEY?.trim();
  if (fromEnv) return fromEnv;
  if (cache.continuationKey) return cache.continuationKey;
  cache.continuationKeyLoad ??= loadOrCreatePersistedKey()
    .then((secret) => {
      cache.continuationKey = secret;
      return secret;
    })
    .catch((error: unknown) => {
      cache.continuationKeyLoad = undefined;
      throw error;
    });
  return cache.continuationKeyLoad;
}

async function sign(payload: ContinuationPayload): Promise<string> {
  return createHmac("sha256", await continuationKey()).update(canonicalJson(payload)).digest("hex");
}

export function hashOperatorNonce(nonce: string): string {
  return sha256({ nonce });
}

export async function sealContinuation(payload: ContinuationPayload): Promise<string> {
  const body = { payload, hash: sha256(payload), sig: await sign(payload) };
  return Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
}

export async function openContinuation(token: string): Promise<ContinuationPayload> {
  let parsed: { payload?: ContinuationPayload; hash?: string; sig?: string };
  try {
    const decoded = Buffer.from(token, "base64url");
    if (decoded.toString("base64url") !== token) throw new Error("Continuation token is malformed");
    parsed = JSON.parse(decoded.toString("utf8")) as { payload?: ContinuationPayload; hash?: string; sig?: string };
  } catch {
    throw new Error("Continuation token is malformed");
  }
  if (!parsed.payload || !parsed.hash || !parsed.sig) throw new Error("Continuation token is incomplete");
  const expectedHash = sha256(parsed.payload);
  if (expectedHash !== parsed.hash) throw new Error("Continuation token failed integrity check");
  const expectedSig = await sign(parsed.payload);
  const left = Buffer.from(expectedSig, "hex");
  const right = Buffer.from(parsed.sig, "hex");
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    throw new Error("Continuation token failed signature check");
  }
  if (parsed.payload.v !== 1) throw new Error("Unsupported continuation version");
  return parsed.payload;
}

export function assertOperatorNonce(payload: ContinuationPayload, nonce: string | undefined): void {
  if (!payload.operatorNonceHash || !nonce || hashOperatorNonce(nonce) !== payload.operatorNonceHash) {
    throw new Error("Operator approval nonce is missing or does not match this run");
  }
}

export function planHash(plan: Array<{ action: string; target: string; params: unknown }>): string {
  return sha256(plan.map((step) => ({ action: step.action, target: step.target, params: step.params })));
}

export function resetContinuationKeyCacheForTests(): void {
  cache.continuationKey = undefined;
  cache.continuationKeyLoad = undefined;
}
