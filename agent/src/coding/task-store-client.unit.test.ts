import { describe, expect, test } from "bun:test";
import { DEFAULT_CLAIM_TTL_MS, resolveClaimTtlMs } from "./claim-ttl.ts";
import { resolveTaskStoreConfig } from "./task-store-client.ts";

describe("resolveTaskStoreConfig", () => {
  test("env missing -> empty values, not configured", () => {
    const cfg = resolveTaskStoreConfig({});
    expect(cfg.baseUrl).toBe("");
    expect(cfg.token).toBe("");
    expect(cfg.configured).toBe(false);
  });

  test("only one of URL/token set -> not configured", () => {
    expect(
      resolveTaskStoreConfig({ SHIPWRIGHT_TASK_STORE_URL: "http://ts" })
        .configured,
    ).toBe(false);
    expect(
      resolveTaskStoreConfig({ SHIPWRIGHT_TASK_STORE_TOKEN: "t" }).configured,
    ).toBe(false);
  });

  test("env present -> configured with bearer + json headers", () => {
    const cfg = resolveTaskStoreConfig({
      SHIPWRIGHT_TASK_STORE_URL: "http://ts:3000",
      SHIPWRIGHT_TASK_STORE_TOKEN: "tok",
    });
    expect(cfg.configured).toBe(true);
    expect(cfg.baseUrl).toBe("http://ts:3000");
    expect(cfg.token).toBe("tok");
    expect(cfg.headers).toEqual({
      Authorization: "Bearer tok",
      "Content-Type": "application/json",
    });
    expect(cfg.authHeaders).toEqual({ Authorization: "Bearer tok" });
  });

  test("trims whitespace and strips one trailing slash", () => {
    const cfg = resolveTaskStoreConfig({
      SHIPWRIGHT_TASK_STORE_URL: "  http://ts/  ",
      SHIPWRIGHT_TASK_STORE_TOKEN: "  tok\n",
    });
    expect(cfg.baseUrl).toBe("http://ts");
    expect(cfg.token).toBe("tok");
    expect(cfg.headers.Authorization).toBe("Bearer tok");
  });

  test("whitespace-only values are unconfigured", () => {
    expect(
      resolveTaskStoreConfig({
        SHIPWRIGHT_TASK_STORE_URL: "   ",
        SHIPWRIGHT_TASK_STORE_TOKEN: " ",
      }).configured,
    ).toBe(false);
  });

  test("defaults to process.env", () => {
    const prev = process.env.SHIPWRIGHT_TASK_STORE_URL;
    process.env.SHIPWRIGHT_TASK_STORE_URL = "http://env/";
    try {
      expect(resolveTaskStoreConfig().baseUrl).toBe("http://env");
    } finally {
      if (prev === undefined) delete process.env.SHIPWRIGHT_TASK_STORE_URL;
      else process.env.SHIPWRIGHT_TASK_STORE_URL = prev;
    }
  });
});

describe("resolveClaimTtlMs", () => {
  test("unset -> default; set -> parsed number", () => {
    expect(resolveClaimTtlMs({})).toBe(DEFAULT_CLAIM_TTL_MS);
    expect(
      resolveClaimTtlMs({ SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS: "1234" }),
    ).toBe(1234);
  });
});
