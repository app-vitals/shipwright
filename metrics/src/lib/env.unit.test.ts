/**
 * metrics/src/lib/env.unit.test.ts
 * Unit tests for validateRequiredEnv — fail-fast on missing environment variables.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  getCacheTtlMs,
  getPublicMode,
  getPublicRepo,
  getQualityTabEnabled,
  getTaskStoreAccountId,
  validatePublicModeEnv,
  validateRequiredEnv,
  warnRemovedEnvVars,
} from "./env.ts";

describe("validateRequiredEnv", () => {
  const TEST_VAR_A = "METRICS_TEST_REQUIRED_VAR_A";
  const TEST_VAR_B = "METRICS_TEST_REQUIRED_VAR_B";

  beforeEach(() => {
    delete process.env[TEST_VAR_A];
    delete process.env[TEST_VAR_B];
  });

  afterEach(() => {
    delete process.env[TEST_VAR_A];
    delete process.env[TEST_VAR_B];
  });

  it("does nothing when all required vars are set", () => {
    process.env[TEST_VAR_A] = "value-a";
    process.env[TEST_VAR_B] = "value-b";
    expect(() => validateRequiredEnv([TEST_VAR_A, TEST_VAR_B])).not.toThrow();
  });

  it("does nothing when the required list is empty", () => {
    expect(() => validateRequiredEnv([])).not.toThrow();
  });

  it("throws when a single required var is missing", () => {
    expect(() => validateRequiredEnv([TEST_VAR_A])).toThrow();
  });

  it("error message includes the missing var name", () => {
    expect(() => validateRequiredEnv([TEST_VAR_A])).toThrow(TEST_VAR_A);
  });

  it("throws listing ALL missing vars, not just the first", () => {
    let message = "";
    try {
      validateRequiredEnv([TEST_VAR_A, TEST_VAR_B]);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain(TEST_VAR_A);
    expect(message).toContain(TEST_VAR_B);
  });

  it("does not throw when only some vars are missing if all provided are set", () => {
    process.env[TEST_VAR_A] = "set";
    expect(() => validateRequiredEnv([TEST_VAR_A])).not.toThrow();
  });

  it("throws when one of two vars is missing", () => {
    process.env[TEST_VAR_A] = "value-a";
    // TEST_VAR_B is not set
    let message = "";
    try {
      validateRequiredEnv([TEST_VAR_A, TEST_VAR_B]);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain(TEST_VAR_B);
    expect(message).not.toContain(TEST_VAR_A);
  });

  it("error message tells the operator what to do", () => {
    let message = "";
    try {
      validateRequiredEnv([TEST_VAR_A]);
    } catch (e) {
      message = (e as Error).message;
    }
    // Should mention setting env vars or .env file
    expect(message.toLowerCase()).toMatch(/env|environment/);
  });
});

describe("getPublicMode", () => {
  beforeEach(() => {
    delete process.env.SHIPWRIGHT_METRICS_PUBLIC_MODE;
  });

  afterEach(() => {
    delete process.env.SHIPWRIGHT_METRICS_PUBLIC_MODE;
  });

  it("returns false by default", () => {
    expect(getPublicMode()).toBe(false);
  });

  it("returns true when SHIPWRIGHT_METRICS_PUBLIC_MODE=true", () => {
    process.env.SHIPWRIGHT_METRICS_PUBLIC_MODE = "true";
    expect(getPublicMode()).toBe(true);
  });

  it("returns true when SHIPWRIGHT_METRICS_PUBLIC_MODE=1", () => {
    process.env.SHIPWRIGHT_METRICS_PUBLIC_MODE = "1";
    expect(getPublicMode()).toBe(true);
  });

  it("returns false for other values", () => {
    process.env.SHIPWRIGHT_METRICS_PUBLIC_MODE = "false";
    expect(getPublicMode()).toBe(false);
    process.env.SHIPWRIGHT_METRICS_PUBLIC_MODE = "0";
    expect(getPublicMode()).toBe(false);
    process.env.SHIPWRIGHT_METRICS_PUBLIC_MODE = "yes";
    expect(getPublicMode()).toBe(false);
  });
});

describe("getPublicRepo", () => {
  beforeEach(() => {
    delete process.env.SHIPWRIGHT_METRICS_PUBLIC_REPO;
  });

  afterEach(() => {
    delete process.env.SHIPWRIGHT_METRICS_PUBLIC_REPO;
  });

  it("returns undefined when unset", () => {
    expect(getPublicRepo()).toBeUndefined();
  });

  it("returns the value when set", () => {
    process.env.SHIPWRIGHT_METRICS_PUBLIC_REPO = "app-vitals/shipwright";
    expect(getPublicRepo()).toBe("app-vitals/shipwright");
  });
});

describe("validatePublicModeEnv", () => {
  beforeEach(() => {
    delete process.env.SHIPWRIGHT_METRICS_PUBLIC_MODE;
    delete process.env.SHIPWRIGHT_METRICS_PUBLIC_REPO;
  });

  afterEach(() => {
    delete process.env.SHIPWRIGHT_METRICS_PUBLIC_MODE;
    delete process.env.SHIPWRIGHT_METRICS_PUBLIC_REPO;
  });

  it("does nothing when PUBLIC_MODE is false", () => {
    expect(() => validatePublicModeEnv()).not.toThrow();
  });

  it("does nothing when PUBLIC_MODE=true and PUBLIC_REPO is set", () => {
    process.env.SHIPWRIGHT_METRICS_PUBLIC_MODE = "true";
    process.env.SHIPWRIGHT_METRICS_PUBLIC_REPO = "app-vitals/shipwright";
    expect(() => validatePublicModeEnv()).not.toThrow();
  });

  it("throws when PUBLIC_MODE=true but PUBLIC_REPO is missing", () => {
    process.env.SHIPWRIGHT_METRICS_PUBLIC_MODE = "true";
    expect(() => validatePublicModeEnv()).toThrow();
  });

  it("error message lists the missing var name", () => {
    process.env.SHIPWRIGHT_METRICS_PUBLIC_MODE = "true";
    let message = "";
    try {
      validatePublicModeEnv();
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("SHIPWRIGHT_METRICS_PUBLIC_REPO");
  });
});

describe("getCacheTtlMs", () => {
  const VAR = "SHIPWRIGHT_METRICS_CACHE_TTL_MS";
  beforeEach(() => {
    delete process.env[VAR];
  });
  afterEach(() => {
    delete process.env[VAR];
  });

  it("defaults to 60000 when unset or empty", () => {
    expect(getCacheTtlMs()).toBe(60_000);
    process.env[VAR] = "";
    expect(getCacheTtlMs()).toBe(60_000);
  });

  it("parses valid non-negative integers including 0", () => {
    process.env[VAR] = "0";
    expect(getCacheTtlMs()).toBe(0);
    process.env[VAR] = "1500";
    expect(getCacheTtlMs()).toBe(1500);
  });

  it("throws a clear error naming the variable for invalid values", () => {
    for (const bad of ["abc", "-1", "1.5", "10s", "NaN", "Infinity"]) {
      process.env[VAR] = bad;
      expect(() => getCacheTtlMs()).toThrow(VAR);
    }
  });
});

describe("getTaskStoreAccountId", () => {
  it("is undefined (all accounts, explicit) when unset or blank", () => {
    expect(getTaskStoreAccountId({})).toBeUndefined();
    expect(
      getTaskStoreAccountId({ METRICS_TASK_STORE_ACCOUNT_ID: "  " }),
    ).toBeUndefined();
  });

  it("returns the trimmed configured account", () => {
    expect(
      getTaskStoreAccountId({ METRICS_TASK_STORE_ACCOUNT_ID: " acct-1 " }),
    ).toBe("acct-1");
  });

  it("treats the literal `all` as all accounts", () => {
    expect(
      getTaskStoreAccountId({ METRICS_TASK_STORE_ACCOUNT_ID: "all" }),
    ).toBeUndefined();
  });
});

describe("getQualityTabEnabled", () => {
  const KEY = "SHIPWRIGHT_METRICS_QUALITY_TAB_ENABLED";
  beforeEach(() => {
    delete process.env[KEY];
  });
  afterEach(() => {
    delete process.env[KEY];
  });

  it("is off by default", () => {
    expect(getQualityTabEnabled()).toBe(false);
  });

  for (const on of ["true", "1"]) {
    it(`is on for ${on}`, () => {
      process.env[KEY] = on;
      expect(getQualityTabEnabled()).toBe(true);
    });
  }

  for (const off of ["false", "0", "", "TRUE", "yes"]) {
    it(`is off for ${JSON.stringify(off)}`, () => {
      process.env[KEY] = off;
      expect(getQualityTabEnabled()).toBe(false);
    });
  }
});

describe("warnRemovedEnvVars", () => {
  const collect = (env: Record<string, string | undefined>): string[] => {
    const messages: string[] = [];
    warnRemovedEnvVars(env, (message) => messages.push(message));
    return messages;
  };

  it("warns, naming METRICS_API_KEYS, when METRICS_DASHBOARD_TOKEN is set", () => {
    const messages = collect({ METRICS_DASHBOARD_TOKEN: "made-up-value" });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("METRICS_DASHBOARD_TOKEN");
    expect(messages[0]).toContain("METRICS_API_KEYS");
    expect(messages[0]).not.toContain("made-up-value");
  });

  it("is silent when the variable is unset or empty", () => {
    expect(collect({})).toEqual([]);
    expect(collect({ METRICS_DASHBOARD_TOKEN: "" })).toEqual([]);
  });
});
