import { describe, expect, test } from "bun:test";
import { GhAuthError } from "@app-vitals/agent-runtime/gh-helpers";
import { GH_AUTH_WARN_INTERVAL_MS, withGhAuthGuard } from "./gh-auth-guard.ts";

function setup(tick: () => Promise<void>) {
  const warns: string[] = [];
  let t = 1_000;
  const run = withGhAuthGuard(tick, {
    agentName: "doc",
    now: () => t,
    warn: (m) => warns.push(m),
  });
  return { run, warns, advance: (ms: number) => (t += ms) };
}

describe("withGhAuthGuard", () => {
  test("GhAuthError warns once with [gh-auth] prefix and does not throw", async () => {
    const { run, warns } = setup(async () => {
      throw new GhAuthError("Bad credentials");
    });
    await run();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toStartWith("[gh-auth]");
    expect(warns[0]).toContain("doc");
  });

  test("rate-limits within the window and logs again after it", async () => {
    const { run, warns, advance } = setup(async () => {
      throw new GhAuthError("HTTP 401");
    });
    await run();
    advance(GH_AUTH_WARN_INTERVAL_MS - 1);
    await run();
    expect(warns).toHaveLength(1);
    advance(1);
    await run();
    expect(warns).toHaveLength(2);
  });

  test("non-GhAuthError propagates unchanged", async () => {
    const boom = new Error("TLS handshake timeout");
    const { run, warns } = setup(async () => {
      throw boom;
    });
    await expect(run()).rejects.toBe(boom);
    expect(warns).toHaveLength(0);
  });

  test("successful tick passes through", async () => {
    let ran = false;
    const { run, warns } = setup(async () => {
      ran = true;
    });
    await run();
    expect(ran).toBe(true);
    expect(warns).toHaveLength(0);
  });
});
