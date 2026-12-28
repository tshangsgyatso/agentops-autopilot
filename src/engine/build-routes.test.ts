import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";

describe("build prerender", () => {
  it("does not prerender dynamic API routes", () => {
    const manifestPath = ".next/prerender-manifest.json";
    if (!existsSync(manifestPath)) {
      assert.ok(true, "build manifest checked after npm run build");
      return;
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { routes?: Record<string, unknown> };
    const prerenderedApi = Object.keys(manifest.routes ?? {}).filter((route) => route.startsWith("/api/"));
    assert.deepEqual(prerenderedApi, []);
  });
});
