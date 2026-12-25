/**
 * agent/src/coding/extension.unit.test.ts
 *
 * Wiring test: the coding extension registers the cron PR label pass on the
 * shared periodic-pass list.
 */

import { describe, expect, test } from "bun:test";
import type { AgentExtensionContext } from "@app-vitals/agent-runtime/agent-extension";
import { createCodingExtension } from "./extension.ts";

describe("createCodingExtension periodicPasses", () => {
  test("registers the pr-cron-labels pass with its log prefix", () => {
    const ctx = {
      config: { shipwright: {} },
    } as unknown as AgentExtensionContext;
    const passes = createCodingExtension(ctx).periodicPasses ?? [];
    const pass = passes.find((p) => p.name === "pr-cron-labels");
    expect(pass?.logPrefix).toBe("[pr-cron-labels]");
    expect(typeof pass?.run).toBe("function");
  });

  test("registers the worktree-finished-pr-cleanup pass", () => {
    const ctx = {
      config: { shipwright: {} },
    } as unknown as AgentExtensionContext;
    const passes = createCodingExtension(ctx).periodicPasses ?? [];
    const pass = passes.find((p) => p.name === "worktree-finished-pr-cleanup");
    expect(pass?.logPrefix).toBe("[worktree-finished-pr-cleanup]");
  });

  test("keeps the pre-existing passes registered", () => {
    const ctx = {
      config: { shipwright: {} },
    } as unknown as AgentExtensionContext;
    const names = (createCodingExtension(ctx).periodicPasses ?? []).map(
      (p) => p.name,
    );
    expect(names).toEqual(
      expect.arrayContaining(["pr-state", "review-state", "pr-census"]),
    );
  });
});

describe("createCodingExtension dispatchLoop tick offset", () => {
  const ctx = {
    config: { shipwright: { agentId: "" } },
  } as unknown as AgentExtensionContext;

  test("waits the offset before invoking the orchestrator tick", async () => {
    const events: string[] = [];
    const ext = createCodingExtension(ctx, {
      createOrchestrator: (async () => async () => {
        events.push("tick");
      }) as never,
      tickOffset: {
        offsetMs: 7_000,
        sleep: async (ms) => {
          events.push(`sleep:${ms}`);
        },
      },
    });
    await ext.dispatchLoop?.("loop-cron");
    expect(events).toEqual(["sleep:7000", "tick"]);
  });

  test("does not sleep when the offset is 0 (missing agent id)", async () => {
    const events: string[] = [];
    const ext = createCodingExtension(ctx, {
      createOrchestrator: (async () => async () => {
        events.push("tick");
      }) as never,
      tickOffset: {
        sleep: async (ms) => {
          events.push(`sleep:${ms}`);
        },
      },
    });
    await ext.dispatchLoop?.("loop-cron");
    expect(events).toEqual(["tick"]);
  });
});
