import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig, REQUIRED_UPSTREAM_VARS } from "./config.ts";

const FULL = {
  SHIPWRIGHT_TASK_STORE_URL: "http://task-store.internal:3002",
  SHIPWRIGHT_TASK_STORE_TOKEN: "ts-secret-token",
  SHIPWRIGHT_METRICS_URL: "http://metrics.internal:3001",
  SHIPWRIGHT_METRICS_API_KEY: "metrics-secret-key",
};

describe("loadConfig", () => {
  test("reads all four upstream variables", () => {
    expect(loadConfig(FULL)).toEqual({
      taskStore: {
        baseUrl: FULL.SHIPWRIGHT_TASK_STORE_URL,
        token: "ts-secret-token",
      },
      metrics: {
        baseUrl: FULL.SHIPWRIGHT_METRICS_URL,
        token: "metrics-secret-key",
      },
    });
  });

  for (const name of REQUIRED_UPSTREAM_VARS) {
    test(`names ${name} when it is missing or blank`, () => {
      for (const value of [undefined, "", "   "]) {
        const env: Record<string, string | undefined> = {
          ...FULL,
          [name]: value,
        };
        expect(() => loadConfig(env)).toThrow(ConfigError);
        try {
          loadConfig(env);
        } catch (e) {
          expect((e as Error).message).toContain(name);
        }
      }
    });
  }

  test("names every missing variable and never echoes values", () => {
    try {
      loadConfig({ SHIPWRIGHT_TASK_STORE_TOKEN: "ts-secret-token" });
      throw new Error("expected throw");
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain("SHIPWRIGHT_TASK_STORE_URL");
      expect(msg).toContain("SHIPWRIGHT_METRICS_URL");
      expect(msg).toContain("SHIPWRIGHT_METRICS_API_KEY");
      expect(msg).not.toContain("SHIPWRIGHT_TASK_STORE_TOKEN");
      expect(msg).not.toContain("ts-secret-token");
    }
  });

  test("rejects a malformed URL without echoing it", () => {
    try {
      loadConfig({ ...FULL, SHIPWRIGHT_METRICS_URL: "not a url?k=hunter2" });
      throw new Error("expected throw");
    } catch (e) {
      expect((e as Error).message).toContain("SHIPWRIGHT_METRICS_URL");
      expect((e as Error).message).not.toContain("hunter2");
    }
  });
});
