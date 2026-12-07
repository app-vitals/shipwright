import { describe, expect, test } from "bun:test";
import { isAgentToken, resolveAccountId } from "./account-id.ts";

describe("isAgentToken", () => {
  test("set and non-blank", () => {
    expect(isAgentToken({ SHIPWRIGHT_AGENT_ID: "a1" })).toBe(true);
  });
  test("unset or blank", () => {
    expect(isAgentToken({})).toBe(false);
    expect(isAgentToken({ SHIPWRIGHT_AGENT_ID: "  " })).toBe(false);
  });
});

describe("resolveAccountId", () => {
  test("agent token: undefined even when a flag and env are given", () => {
    expect(
      resolveAccountId({
        flag: "f",
        env: { SHIPWRIGHT_AGENT_ID: "a1", SHIPWRIGHT_ACCOUNT_ID: "e" },
      }),
    ).toBeUndefined();
  });
  test("admin token: flag wins over env", () => {
    expect(
      resolveAccountId({ flag: " acme ", env: { SHIPWRIGHT_ACCOUNT_ID: "e" } }),
    ).toBe("acme");
  });
  test("admin token: env fallback is trimmed", () => {
    expect(resolveAccountId({ env: { SHIPWRIGHT_ACCOUNT_ID: " e1 " } })).toBe(
      "e1",
    );
  });
  test("admin token: blank agent id counts as admin", () => {
    expect(
      resolveAccountId({
        env: { SHIPWRIGHT_AGENT_ID: " ", SHIPWRIGHT_ACCOUNT_ID: "e1" },
      }),
    ).toBe("e1");
  });
  test("admin token, nothing configured: error names env and flag", () => {
    expect(() =>
      resolveAccountId({
        flagName: "--account-id",
        env: { SHIPWRIGHT_ACCOUNT_ID: "  " },
      }),
    ).toThrow(/SHIPWRIGHT_ACCOUNT_ID or --account-id/);
  });
  test("error without a flag names only the env var", () => {
    expect(() => resolveAccountId({ env: {} })).toThrow(
      /set SHIPWRIGHT_ACCOUNT_ID \(/,
    );
  });
});
