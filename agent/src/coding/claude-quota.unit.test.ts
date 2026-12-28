import { describe, expect, test } from "bun:test";
import { ClaudeRunError } from "@app-vitals/agent-runtime/claude";
import {
  CLAUDE_QUOTA_FALLBACK_MS,
  CLAUDE_QUOTA_JITTER_MAX_MS,
  computeQuotaResumeAt,
  isClaudeQuotaError,
  parseQuotaResetAt,
} from "./claude-quota";

const MSG =
  "claude exited 1: api_error_status=429 You've hit your weekly limit · resets 8pm (UTC)";
const quotaErr = (status: number | undefined = 429, msg = MSG) =>
  new ClaudeRunError(msg, status, "r", "s");

describe("isClaudeQuotaError", () => {
  test("matches 429 ClaudeRunError with limit message", () => {
    expect(isClaudeQuotaError(quotaErr())).toBe(true);
  });
  test("rejects other statuses, messages and error types", () => {
    expect(isClaudeQuotaError(quotaErr(500))).toBe(false);
    expect(isClaudeQuotaError(quotaErr(429, "rate limited, slow down"))).toBe(
      false,
    );
    expect(isClaudeQuotaError(new Error(MSG))).toBe(false);
    expect(isClaudeQuotaError("nope")).toBe(false);
  });
});

describe("parseQuotaResetAt", () => {
  const now = Date.parse("2026-07-10T15:00:00Z");
  test("8pm -> same day 20:00 UTC when still ahead", () => {
    expect(parseQuotaResetAt(MSG, now)).toBe(
      Date.parse("2026-07-10T20:00:00Z"),
    );
  });
  test("rolls to next day when time has passed", () => {
    expect(parseQuotaResetAt("resets 8am (UTC)", now)).toBe(
      Date.parse("2026-07-11T08:00:00Z"),
    );
  });
  test("handles minutes, 12am and 12pm", () => {
    expect(parseQuotaResetAt("resets 8:30pm (UTC)", now)).toBe(
      Date.parse("2026-07-10T20:30:00Z"),
    );
    expect(parseQuotaResetAt("resets 12am (UTC)", now)).toBe(
      Date.parse("2026-07-11T00:00:00Z"),
    );
    expect(parseQuotaResetAt("resets 12pm (UTC)", now)).toBe(
      Date.parse("2026-07-11T12:00:00Z"),
    );
  });
  test("undefined for unparseable or non-UTC", () => {
    expect(parseQuotaResetAt("hit your limit", now)).toBeUndefined();
    expect(parseQuotaResetAt("resets 8pm (America/New_York)", now)).toBe(
      undefined,
    );
    expect(parseQuotaResetAt("resets 13pm (UTC)", now)).toBeUndefined();
  });
});

describe("computeQuotaResumeAt", () => {
  const now = Date.parse("2026-07-10T15:00:00Z");
  test("uses reset plus jitter", () => {
    expect(computeQuotaResumeAt(MSG, now, () => 0)).toBe(
      Date.parse("2026-07-10T20:00:00Z"),
    );
    expect(computeQuotaResumeAt(MSG, now, () => 0.5)).toBe(
      Date.parse("2026-07-10T20:00:00Z") + CLAUDE_QUOTA_JITTER_MAX_MS / 2,
    );
  });
  test("jitter strictly below max", () => {
    const t = computeQuotaResumeAt(MSG, now, () => 0.999999);
    expect(t).toBeLessThan(
      Date.parse("2026-07-10T20:00:00Z") + CLAUDE_QUOTA_JITTER_MAX_MS,
    );
  });
  test("falls back to 60 minutes when unparseable", () => {
    expect(computeQuotaResumeAt("hit your limit", now, () => 0)).toBe(
      now + CLAUDE_QUOTA_FALLBACK_MS,
    );
  });
});
