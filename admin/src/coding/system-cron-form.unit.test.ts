/**
 * admin/src/coding/system-cron-form.unit.test.ts
 * Unit tests for the system-crons template form validation (SCR-1.4).
 */

import { describe, expect, it } from "bun:test";
import { MAX_SCOPE_REPOS, validateScopeForm } from "./system-cron-form.ts";

describe("validateScopeForm", () => {
  it("treats a missing scope as untouched (no change to the definition)", () => {
    expect(validateScopeForm({})).toEqual({ ok: true, value: undefined });
    expect(validateScopeForm({ repos: ["a/b"] })).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it("'all' clears repos regardless of what was submitted", () => {
    expect(
      validateScopeForm({ repoScope: "all", repos: ["acme/web"] }),
    ).toEqual({ ok: true, value: { repoScope: "all", repos: [] } });
  });

  it("'selected' keeps trimmed, de-duplicated repos in first-seen order", () => {
    expect(
      validateScopeForm({
        repoScope: "selected",
        repos: [" acme/web ", "acme/api", "acme/web", ""],
      }),
    ).toEqual({
      ok: true,
      value: { repoScope: "selected", repos: ["acme/web", "acme/api"] },
    });
  });

  it("rejects 'selected' with nothing checked", () => {
    for (const repos of [undefined, [], ["", "  "]]) {
      const r = validateScopeForm({ repoScope: "selected", repos });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.errors).toEqual([
          "Select at least one repository, or choose All repositories.",
        ]);
      }
    }
  });

  it("rejects unknown scopes, malformed repos, and oversized selections", () => {
    const bad = validateScopeForm({ repoScope: "some" });
    expect(bad.ok).toBe(false);
    const malformed = validateScopeForm({
      repoScope: "selected",
      repos: ["not-a-repo", "acme/ok"],
    });
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.errors[0]).toContain("not-a-repo");
    const many = validateScopeForm({
      repoScope: "selected",
      repos: Array.from({ length: MAX_SCOPE_REPOS + 1 }, (_, i) => `o/r${i}`),
    });
    expect(many.ok).toBe(false);
  });
});
