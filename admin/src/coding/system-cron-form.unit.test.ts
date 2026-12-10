/**
 * admin/src/coding/system-cron-form.unit.test.ts
 * Unit tests for the system-crons template form validation (SCR-1.4).
 */

import { describe, expect, it } from "bun:test";
import {
  CRON_ID_RE,
  MAX_SCOPE_REPOS,
  validateCronForm,
  validateScopeForm,
} from "./system-cron-form.ts";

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

describe("validateCronForm", () => {
  const good = {
    id: "weekly-audit",
    name: "Weekly audit",
    schedule: "0 9 * * 1",
    titleTemplate: "Audit: {repo}",
    descriptionTemplate: "Audit {repo}.",
    repoScope: "all",
  };

  it("accepts a valid create form and trims text fields", () => {
    const r = validateCronForm(
      { ...good, id: " weekly-audit ", schedule: " 0 9 * * 1 " },
      { mode: "create" },
    );
    expect(r).toEqual({
      ok: true,
      value: {
        id: "weekly-audit",
        name: "Weekly audit",
        schedule: "0 9 * * 1",
        titleTemplate: "Audit: {repo}",
        descriptionTemplate: "Audit {repo}.",
        repoScope: "all",
        repos: [],
      },
    });
  });

  it("defaults the scope to all on create and carries selected repos", () => {
    const { repoScope: _s, ...noScope } = good;
    const r = validateCronForm(noScope, { mode: "create" });
    expect(r.ok && r.value.repoScope).toBe("all");
    const sel = validateCronForm(
      { ...good, repoScope: "selected", repos: ["acme/web"] },
      { mode: "create" },
    );
    expect(sel.ok && sel.value.repos).toEqual(["acme/web"]);
  });

  it("edit mode ignores id and omits it from the value", () => {
    const r = validateCronForm({ ...good, id: "" }, { mode: "edit" });
    expect(r.ok).toBe(true);
    if (r.ok) expect("id" in r.value).toBe(false);
  });

  it("rejects ids the task-id rule does not allow", () => {
    for (const id of [
      "",
      "Upper",
      "-lead",
      "has space",
      "a_b",
      "x".repeat(64),
    ]) {
      const r = validateCronForm({ ...good, id }, { mode: "create" });
      expect(r.ok).toBe(false);
    }
    expect(CRON_ID_RE.test("a")).toBe(true);
    expect(CRON_ID_RE.test("x".repeat(63))).toBe(true);
  });

  it("rejects built-in and already-used ids with distinct messages", () => {
    const opts = {
      mode: "create" as const,
      builtInIds: new Set(["docs-freshness"]),
      takenIds: new Set(["mine"]),
    };
    const b = validateCronForm({ ...good, id: "docs-freshness" }, opts);
    const t = validateCronForm({ ...good, id: "mine" }, opts);
    expect(!b.ok && b.errors[0]).toContain("built-in");
    expect(!t.ok && t.errors[0]).toContain("already used");
  });

  it("rejects invalid schedules with the scheduler's parser", () => {
    for (const schedule of [
      "",
      "* * *",
      "61 * * * *",
      "a b c d e",
      "* * * * * *",
    ]) {
      const r = validateCronForm({ ...good, schedule }, { mode: "edit" });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors.join(" ").toLowerCase()).toContain("schedule");
    }
  });

  it("rejects empty name and templates, reporting every problem", () => {
    const r = validateCronForm(
      { ...good, name: " ", titleTemplate: "", descriptionTemplate: "  " },
      { mode: "edit" },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toHaveLength(3);
  });

  it("surfaces scope errors", () => {
    const r = validateCronForm(
      { ...good, repoScope: "selected", repos: [] },
      { mode: "edit" },
    );
    expect(r.ok).toBe(false);
  });
});
