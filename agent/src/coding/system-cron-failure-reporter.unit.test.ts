/**
 * agent/src/coding/system-cron-failure-reporter.unit.test.ts
 *
 * Unit tests for createSystemCronFailureReporter — an injected fake task read
 * and fake capture function; no Sentry SDK, no HTTP.
 */

import { describe, expect, test } from "bun:test";
import type { Task } from "./check-helpers.ts";
import { createSystemCronFailureReporter } from "./system-cron-failure-reporter.ts";

const task = (over: Partial<Task> = {}): Task => ({
  id: "task-123",
  title: "Error patrol: acme/api",
  status: "blocked",
  source: "system-cron",
  originRef: "error-patrol",
  repo: "Acme/API",
  blockedReason: "provider returned 401",
  ...over,
});

interface Captured {
  error: Error;
  hint?: { fingerprint: string[] };
}

function makeCapture() {
  const captured: Captured[] = [];
  return {
    captured,
    sentryClient: {
      captureException(error: unknown, hint?: { fingerprint: string[] }) {
        captured.push({ error: error as Error, hint });
      },
    },
  };
}

async function reportOne(over: Partial<Task> = {}) {
  const { captured, sentryClient } = makeCapture();
  await createSystemCronFailureReporter({
    getTask: async () => task(over),
    sentryClient,
  })("task-123");
  return captured;
}

describe("createSystemCronFailureReporter", () => {
  test("captures a blocked system-cron task once, with cron, repo and reason only", async () => {
    const captured = await reportOne();
    expect(captured).toHaveLength(1);
    expect(captured[0]?.error.name).toBe("SystemCronBlockedError");
    expect(captured[0]?.error.message).toBe(
      "system cron error-patrol blocked for Acme/API: provider returned 401",
    );
    expect(captured[0]?.hint).toEqual({
      fingerprint: ["system-cron-blocked", "error-patrol", "acme/api"],
    });
  });

  test("uses the same fingerprint across runs, whatever the task or reason", async () => {
    const first = await reportOne({ id: "a", blockedReason: "one" });
    const second = await reportOne({
      id: "b",
      repo: "acme/api",
      blockedReason: "two",
    });
    expect(first[0]?.hint).toEqual(second[0]?.hint as never);
  });

  test("says so when no reason was recorded", async () => {
    const captured = await reportOne({ blockedReason: undefined });
    expect(captured[0]?.error.message).toEndWith(": no reason recorded");
  });

  test("ignores other statuses, sources and tasks missing cron or repo", async () => {
    for (const over of [
      { status: "done" as const },
      { status: "pending" as const },
      { source: "security-fix" },
      { originRef: undefined },
      { repo: undefined },
    ])
      expect(await reportOne(over)).toEqual([]);
    const { captured, sentryClient } = makeCapture();
    await createSystemCronFailureReporter({
      getTask: async () => null,
      sentryClient,
    })("gone");
    expect(captured).toEqual([]);
  });

  test("redacts secret-shaped material before capping the reason", async () => {
    const token = `ghp_${"a".repeat(36)}`;
    const captured = await reportOne({
      blockedReason: `${"y".repeat(280)} ${token} ${"z".repeat(400)}`,
    });
    const message = captured[0]?.error.message ?? "";
    expect(message).not.toContain("ghp_");
    expect(message.length).toBeLessThan(400);
  });

  test("without Sentry it is a no-op and reads no task", async () => {
    let reads = 0;
    await createSystemCronFailureReporter({
      getTask: async () => {
        reads += 1;
        return task();
      },
      sentryClient: undefined,
    })("task-123");
    expect(reads).toBe(0);
  });

  test("swallows a failing task read or capture", async () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const { sentryClient } = makeCapture();
      await createSystemCronFailureReporter({
        getTask: async () => {
          throw new Error("task-store GET → 500");
        },
        sentryClient,
      })("task-123");
      await createSystemCronFailureReporter({
        getTask: async () => task(),
        sentryClient: {
          captureException() {
            throw new Error("sdk down");
          },
        },
      })("task-123");
    } finally {
      console.warn = originalWarn;
    }
    expect(warnings).toHaveLength(2);
  });
});
