/**
 * agent-playwright-pin.content.test.ts
 *
 * agent/package.json pins playwright to the exact version @app-vitals/agent-runtime
 * pins, so CI's browser install and the runtime's launchBrowser() use the same
 * build. Renovate is disabled for that entry (renovate.json) because it moves
 * with the agent-runtime bump; this test is what catches a drift.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = import.meta.dir;

describe("agent playwright pin", () => {
  it("matches the playwright version pinned by the locked @app-vitals/agent-runtime", () => {
    const agentPkg = JSON.parse(
      readFileSync(join(ROOT, "agent/package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    const lock = readFileSync(join(ROOT, "bun.lock"), "utf8");

    const line = lock
      .split("\n")
      .find((l) => l.includes('"@app-vitals/agent-runtime": ["@app-vitals/agent-runtime@'));
    expect(line).toBeDefined();
    const runtimePin = /"playwright": "([^"]+)"/.exec(line as string)?.[1];
    expect(runtimePin).toBeDefined();

    expect(agentPkg.dependencies?.playwright).toBe(runtimePin as string);
  });
});
