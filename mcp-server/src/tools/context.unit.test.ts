import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resolveAccount } from "./common-inputs.ts";
import { contextFromEnv } from "./context.ts";

const KEYS = [
  "SHIPWRIGHT_TASK_STORE_URL",
  "SHIPWRIGHT_TASK_STORE_TOKEN",
  "SHIPWRIGHT_METRICS_URL",
  "SHIPWRIGHT_METRICS_API_KEY",
] as const;

describe("contextFromEnv", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("builds without any upstream variables set", () => {
    expect(() => contextFromEnv()).not.toThrow();
  });

  it("needs only the task-store pair to read the task store", () => {
    process.env.SHIPWRIGHT_TASK_STORE_URL = "http://task-store.test";
    process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "t";
    const ctx = contextFromEnv();
    expect(ctx.taskStore).toBe(ctx.taskStore);
    expect(() => ctx.metrics).toThrow("SHIPWRIGHT_METRICS_URL must be set");
  });

  it("reads the metrics key from SHIPWRIGHT_METRICS_API_KEY, matching config.ts", () => {
    process.env.SHIPWRIGHT_METRICS_URL = "http://metrics.test";
    expect(() => contextFromEnv().metrics).toThrow(
      "SHIPWRIGHT_METRICS_API_KEY must be set",
    );
    process.env.SHIPWRIGHT_METRICS_API_KEY = "k";
    const ctx = contextFromEnv();
    expect(ctx.metrics).toBe(ctx.metrics);
  });

  it("shares readers across contexts so the account cache hits across tool calls", async () => {
    process.env.SHIPWRIGHT_METRICS_URL = "http://metrics-shared.test";
    process.env.SHIPWRIGHT_METRICS_API_KEY = "k";
    const first = contextFromEnv();
    const second = contextFromEnv();
    expect(second.metrics).toBe(first.metrics);

    process.env.SHIPWRIGHT_METRICS_API_KEY = "other";
    expect(contextFromEnv().metrics).not.toBe(first.metrics);

    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      return new Response(
        JSON.stringify({ accounts: [{ id: "a1", name: "Acme" }] }),
      );
    }) as unknown as typeof fetch;
    try {
      expect(await resolveAccount(first, "a1")).toEqual({
        id: "a1",
        name: "Acme",
      });
      expect(await resolveAccount(second, "Acme")).toEqual({
        id: "a1",
        name: "Acme",
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(calls).toHaveLength(1);
  });
});
