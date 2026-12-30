import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  assertOperatorNonce,
  hashOperatorNonce,
  openContinuation,
  resetContinuationKeyCacheForTests,
  sealContinuation,
} from "@/runtime/continuation";
import type { ContinuationPayload } from "@/lib/types";

const payload: ContinuationPayload = {
  v: 1,
  seed: 7,
  runId: "run-continuation-test",
  chaos: {
    injectToolTimeout: false,
    injectRateLimit: false,
    injectPartialTelemetryLoss: false,
    injectSustainedOutage: false,
  },
  sessionMemory: [],
  planHash: "plan",
  engine: "builtin",
  operatorNonceHash: hashOperatorNonce("browser-nonce"),
};

function childEnv(dbDir: string, tempDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    AGENTOPS_CONTINUATION_KEY: "",
    AGENTOPS_LOCAL_DB_DIR: dbDir,
    TMPDIR: tempDir,
    NODE_TEST_CONTEXT: "",
    NODE_ENV: "development",
  };
}

describe("continuation signing key", () => {
  it("keeps a paused token verifiable after a restart and across isolated temp directories", () => {
    const sharedDir = mkdtempSync(join(tmpdir(), "agentops-cont-db-"));
    const tmpA = mkdtempSync(join(tmpdir(), "agentops-cont-a-"));
    const tmpB = mkdtempSync(join(tmpdir(), "agentops-cont-b-"));
    const restartTmp = mkdtempSync(join(tmpdir(), "agentops-cont-restart-"));
    const work = mkdtempSync(join(tmpdir(), "agentops-cont-work-"));
    const sealScript = join(work, "seal.mts");
    const openScript = join(work, "open.mts");
    writeFileSync(
      sealScript,
      `import { sealContinuation } from ${JSON.stringify(join(process.cwd(), "src/runtime/continuation.ts"))};
import { closeDb } from ${JSON.stringify(join(process.cwd(), "src/lib/db.ts"))};
const token = await sealContinuation(${JSON.stringify(payload)});
process.stdout.write(token);
await closeDb();
`,
    );
    writeFileSync(
      openScript,
      `import { openContinuation } from ${JSON.stringify(join(process.cwd(), "src/runtime/continuation.ts"))};
import { closeDb } from ${JSON.stringify(join(process.cwd(), "src/lib/db.ts"))};
try {
  await openContinuation(process.argv[2] ?? "");
  process.stdout.write("ok");
} catch (error) {
  process.stdout.write(error instanceof Error ? error.message : String(error));
} finally {
  await closeDb();
}
`,
    );
    try {
      const tsxBin = join(process.cwd(), "node_modules/.bin/tsx");
      const sealed = spawnSync(tsxBin, [sealScript], {
        cwd: process.cwd(),
        env: childEnv(sharedDir, tmpA),
        encoding: "utf8",
      });
      assert.equal(sealed.status, 0, sealed.stderr);
      const token = sealed.stdout.trim();
      assert.ok(token.length > 20);
      assert.equal(existsSync(join(tmpA, "agentops-runtime-continuation.key")), false);

      const opened = spawnSync(tsxBin, [openScript, token], {
        cwd: process.cwd(),
        env: childEnv(sharedDir, tmpB),
        encoding: "utf8",
      });
      assert.equal(opened.status, 0, opened.stderr);
      assert.equal(opened.stdout.trim(), "ok");

      rmSync(tmpA, { recursive: true, force: true });
      const restarted = spawnSync(tsxBin, [openScript, token], {
        cwd: process.cwd(),
        env: childEnv(sharedDir, restartTmp),
        encoding: "utf8",
      });
      assert.equal(restarted.status, 0, restarted.stderr);
      assert.equal(restarted.stdout.trim(), "ok");

      const isolatedDir = mkdtempSync(join(tmpdir(), "agentops-cont-other-"));
      try {
        const isolated = spawnSync(tsxBin, [openScript, token], {
          cwd: process.cwd(),
          env: childEnv(isolatedDir, tmpB),
          encoding: "utf8",
        });
        assert.equal(isolated.stdout.trim(), "Continuation token failed signature check");
      } finally {
        rmSync(isolatedDir, { recursive: true, force: true });
      }
    } finally {
      resetContinuationKeyCacheForTests();
      rmSync(sharedDir, { recursive: true, force: true });
      rmSync(tmpA, { recursive: true, force: true });
      rmSync(tmpB, { recursive: true, force: true });
      rmSync(restartTmp, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("rejects tampered, unsigned, and nonce-mismatched tokens", async () => {
    const token = await sealContinuation(payload);
    const opened = await openContinuation(token);
    assert.equal(opened.runId, payload.runId);
    assertOperatorNonce(opened, "browser-nonce");
    assert.throws(() => assertOperatorNonce(opened, "other-nonce"), /nonce/);
    assert.throws(() => assertOperatorNonce({ ...opened, operatorNonceHash: undefined }, "browser-nonce"), /nonce/);

    const parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as {
      payload: ContinuationPayload;
      hash: string;
      sig: string;
    };
    parsed.sig = `${parsed.sig.slice(0, -2)}aa`;
    const tampered = Buffer.from(JSON.stringify(parsed), "utf8").toString("base64url");
    await assert.rejects(() => openContinuation(tampered), /signature check/);

    const unsigned = Buffer.from(JSON.stringify({ payload: parsed.payload, hash: parsed.hash }), "utf8").toString("base64url");
    await assert.rejects(() => openContinuation(unsigned), /incomplete/);
    await assert.rejects(() => openContinuation("not-a-token"), /malformed|incomplete|integrity|signature/);
    await assert.rejects(() => openContinuation(`${token}x`), /malformed/);
  });
});
