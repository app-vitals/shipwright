/**
 * task-store/src/system-cron-service.unit.test.ts
 * Unit tests for resolveRepoScope (CRS-1.1) and the built-in resolver
 * (resolveSystemCron / resolveAccountSystemCrons) — pure, no DB.
 */

import { describe, expect, it } from "bun:test";
import { UnprocessableEntityError } from "./errors.ts";
import type { SystemCronDefinition } from "./index.ts";
import {
  DEFAULT_SYSTEM_CRONS,
  MAX_FIRE_REPOS,
  resolveAccountSystemCrons,
  resolveRepoScope,
  resolveSystemCron,
} from "./system-cron-service.ts";

describe("resolveRepoScope", () => {
  it("defaults to all with no repos", () => {
    expect(resolveRepoScope({})).toEqual({ repoScope: "all", repos: [] });
  });

  it("'all' clears any supplied repos", () => {
    expect(resolveRepoScope({ repoScope: "all", repos: ["a/b"] })).toEqual({
      repoScope: "all",
      repos: [],
    });
  });

  it("'selected' de-duplicates, preserving first-seen order", () => {
    expect(
      resolveRepoScope({ repoScope: "selected", repos: ["a/b", "c/d", "a/b"] }),
    ).toEqual({ repoScope: "selected", repos: ["a/b", "c/d"] });
  });

  it("rejects an unknown scope", () => {
    expect(() => resolveRepoScope({ repoScope: "some" })).toThrow(
      UnprocessableEntityError,
    );
    expect(() => resolveRepoScope({ repoScope: 1 })).toThrow(
      UnprocessableEntityError,
    );
  });

  it("rejects 'selected' with missing, empty or non-array repos", () => {
    for (const repos of [undefined, [], "a/b", null]) {
      expect(() => resolveRepoScope({ repoScope: "selected", repos })).toThrow(
        UnprocessableEntityError,
      );
    }
  });

  it("rejects invalid org/repo entries", () => {
    for (const bad of ["nope", "a/b/c", "a b/c", 5]) {
      expect(() =>
        resolveRepoScope({ repoScope: "selected", repos: [bad] }),
      ).toThrow(UnprocessableEntityError);
    }
  });

  it("caps at MAX_FIRE_REPOS", () => {
    const ok = Array.from({ length: MAX_FIRE_REPOS }, (_, i) => `a/r${i}`);
    expect(
      resolveRepoScope({ repoScope: "selected", repos: ok }).repos,
    ).toHaveLength(MAX_FIRE_REPOS);
    expect(() =>
      resolveRepoScope({ repoScope: "selected", repos: [...ok, "a/extra"] }),
    ).toThrow(UnprocessableEntityError);
  });

  it("falls back to the current definition for omitted fields", () => {
    const current = { repoScope: "selected", repos: ["a/b"] };
    expect(resolveRepoScope({}, current)).toEqual({
      repoScope: "selected",
      repos: ["a/b"],
    });
    expect(resolveRepoScope({ repos: ["c/d"] }, current).repos).toEqual([
      "c/d",
    ]);
    // current 'all' + repos-only patch: stays 'all', repos ignored.
    expect(
      resolveRepoScope({ repos: ["c/d"] }, { repoScope: "all", repos: [] }),
    ).toEqual({ repoScope: "all", repos: [] });
    expect(() =>
      resolveRepoScope(
        { repoScope: "selected" },
        { repoScope: "all", repos: [] },
      ),
    ).toThrow(UnprocessableEntityError);
  });
});

const BUILT_IN = {
  id: "docs-freshness",
  name: "Docs freshness",
  schedule: "0 7 * * *",
  timezone: "UTC",
  titleTemplate: "Docs freshness: {repo}",
  descriptionTemplate: "/shipwright:research-docs --auto --repo {repo}",
};

function row(over: Partial<SystemCronDefinition> = {}): SystemCronDefinition {
  return {
    id: "docs-freshness",
    accountId: "acct-a",
    name: "Stored name",
    schedule: "0 1 * * *",
    timezone: "UTC",
    enabled: true,
    enabledAt: new Date("2026-11-14T08:00:00.000Z"),
    titleTemplate: "stored title {repo}",
    descriptionTemplate: "stored description {repo}",
    repoScope: "selected",
    repos: ["acme/widgets"],
    maxOpenTasks: 8,
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
    updatedAt: new Date("2026-11-14T08:00:00.000Z"),
    ...over,
  };
}

describe("resolveSystemCron", () => {
  it("a built-in with no stored row is disabled, scope all, in the account", () => {
    expect(resolveSystemCron("acct-a", BUILT_IN, null)).toEqual({
      ...BUILT_IN,
      accountId: "acct-a",
      enabled: false,
      enabledAt: null,
      repoScope: "all",
      repos: [],
      maxOpenTasks: 3,
      createdAt: null,
      updatedAt: null,
      builtIn: true,
    });
  });

  it("a built-in takes only enabled, enabledAt and scope from the stored row", () => {
    const stored = row();
    expect(resolveSystemCron("acct-a", BUILT_IN, stored)).toEqual({
      ...BUILT_IN,
      accountId: "acct-a",
      enabled: true,
      enabledAt: stored.enabledAt,
      repoScope: "selected",
      repos: ["acme/widgets"],
      maxOpenTasks: stored.maxOpenTasks,
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
      builtIn: true,
    });
  });

  it("an account with a stored row reads a changed code default", () => {
    const changed = {
      ...BUILT_IN,
      name: "Docs freshness v2",
      schedule: "30 9 * * 1",
      titleTemplate: "Docs v2: {repo}",
      descriptionTemplate: "/shipwright:research-docs --v2 --repo {repo}",
    };
    const stored = row({
      name: BUILT_IN.name,
      schedule: BUILT_IN.schedule,
      titleTemplate: BUILT_IN.titleTemplate,
      descriptionTemplate: BUILT_IN.descriptionTemplate,
    });
    const resolved = resolveSystemCron("acct-a", changed, stored);
    expect(resolved?.name).toBe("Docs freshness v2");
    expect(resolved?.schedule).toBe("30 9 * * 1");
    expect(resolved?.titleTemplate).toBe("Docs v2: {repo}");
    expect(resolved?.descriptionTemplate).toBe(
      "/shipwright:research-docs --v2 --repo {repo}",
    );
    expect(resolved?.enabled).toBe(true);
  });

  it("a custom cron is its stored row with builtIn false", () => {
    const stored = row({ id: "my-audit", name: "Mine" });
    expect(resolveSystemCron("acct-a", undefined, stored)).toEqual({
      ...stored,
      builtIn: false,
    });
  });

  it("a custom id with no stored row resolves to nothing", () => {
    expect(resolveSystemCron("acct-a", undefined, null)).toBeNull();
  });
});

describe("resolveAccountSystemCrons", () => {
  it("returns every built-in plus the account's custom crons, by id", () => {
    const custom = row({ id: "aaa-custom", name: "Custom" });
    const crons = resolveAccountSystemCrons("acct-a", [
      row({ enabled: true }),
      custom,
    ]);
    expect(crons.map((c) => c.id)).toEqual(
      ["aaa-custom", ...DEFAULT_SYSTEM_CRONS.map((d) => d.id)].sort(),
    );
    for (const c of crons) expect(c.accountId).toBe("acct-a");
    const byId = Object.fromEntries(crons.map((c) => [c.id, c]));
    expect(byId["docs-freshness"]?.enabled).toBe(true);
    expect(byId["docs-freshness"]?.name).toBe("Docs freshness");
    expect(byId["entropy-patrol"]?.enabled).toBe(false);
    expect(byId["aaa-custom"]?.builtIn).toBe(false);
  });

  it("ignores rows from other accounts", () => {
    const crons = resolveAccountSystemCrons("acct-a", [
      row({ accountId: "acct-b", id: "other-custom" }),
      row({ accountId: "acct-b" }),
    ]);
    expect(crons.map((c) => c.id)).not.toContain("other-custom");
    expect(crons.find((c) => c.id === "docs-freshness")?.enabled).toBe(false);
  });
});
