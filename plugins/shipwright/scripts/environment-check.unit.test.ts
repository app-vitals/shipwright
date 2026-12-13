import { describe, expect, test } from "bun:test";
import {
  createDatabaseSql,
  detectServices,
  dropDatabaseSql,
  quoteIdent,
  runAdminStatement,
  outcomeRecord,
  taskDatabaseName,
  taskDatabaseUrl,
} from "./environment-check.ts";

describe("taskDatabaseName", () => {
  test("sanitizes to [a-z0-9_] with a task prefix", () => {
    expect(taskDatabaseName("AEP-4.2/Foo bar")).toBe("task_aep_4_2_foo_bar");
  });
  test("caps length at 63 and stays unique per id", () => {
    const a = taskDatabaseName(`${"x".repeat(100)}a`);
    const b = taskDatabaseName(`${"x".repeat(100)}b`);
    expect(a.length).toBeLessThanOrEqual(63);
    expect(a).toMatch(/^[a-z0-9_]+$/);
    expect(a).not.toBe(b);
  });
  test("is deterministic and handles empty ids", () => {
    expect(taskDatabaseName("t1")).toBe(taskDatabaseName("t1"));
    expect(taskDatabaseName("")).toMatch(/^task_[a-z0-9_]+$/);
  });
});

describe("taskDatabaseUrl", () => {
  test("swaps the database and keeps the query string", () => {
    expect(
      taskDatabaseUrl("postgres://u:p@h:5432/app?sslmode=require", "task_t1"),
    ).toBe("postgres://u:p@h:5432/task_t1?sslmode=require");
  });
  test("adds the database when the URL has no path", () => {
    expect(taskDatabaseUrl("postgres://u:p@h:5432", "task_t1")).toBe(
      "postgres://u:p@h:5432/task_t1",
    );
    expect(taskDatabaseUrl("postgres://h/?sslmode=disable", "task_t1")).toBe(
      "postgres://h/task_t1?sslmode=disable",
    );
  });
  test("keeps percent-encoded credentials", () => {
    expect(taskDatabaseUrl("postgresql://u:p%40x@h/app", "task_t1")).toBe(
      "postgresql://u:p%40x@h/task_t1",
    );
  });
});

describe("detectServices", () => {
  test("finds HOST/PORT pairs and URL vars", () => {
    const r = detectServices({
      POSTGRES_HOST: "pg",
      POSTGRES_PORT: "5432",
      DATABASE_URL: "postgres://u:p@pg:5432/app",
      REDIS_URL: "redis://r:6379",
      MINIO_HOST: "m",
      PATH: "/bin",
    });
    expect(r.services).toEqual([
      { name: "postgres", host: "pg", port: 5432 },
    ]);
    expect(r.databaseUrl).toBe("postgres://u:p@pg:5432/app");
    expect(r.redisUrl).toBe("redis://r:6379");
    expect(r.hasServices).toBe(true);
  });
  test("reports none when nothing is injected", () => {
    expect(detectServices({ PATH: "/bin" })).toEqual({
      services: [],
      databaseUrl: null,
      redisUrl: null,
      hasServices: false,
    });
  });
});

describe("outcomeRecord", () => {
  test.each([
    ["passed", { status: "ran_passed" }],
    ["failed", { status: "ran_failed" }],
    ["no_services", { status: "skipped", reasonCategory: "not_configured" }],
    ["no_integration_layer", { status: "skipped", reasonCategory: "not_configured" }],
    ["not_ready", { status: "skipped", reasonCategory: "missing_dependency" }],
    ["create_failed", { status: "skipped", reasonCategory: "missing_dependency" }],
    ["over_budget", { status: "timed_out", reasonCategory: "check_timeout" }],
    ["missing_credential", { status: "skipped", reasonCategory: "missing_secret" }],
  ] as const)("%s", (outcome, expected) => {
    expect(outcomeRecord(outcome)).toEqual({
      checkName: "environment-integration",
      ...expected,
    });
  });
  test("ran_failed never carries a reasonCategory", () => {
    expect("reasonCategory" in outcomeRecord("failed")).toBe(false);
  });
});

describe("create/drop database SQL", () => {
  test("quoteIdent wraps in double quotes and doubles embedded quotes", () => {
    expect(quoteIdent("task_x")).toBe('"task_x"');
    expect(quoteIdent('a"b')).toBe('"a""b"');
  });
  test("create and drop quote the identifier", () => {
    expect(createDatabaseSql("task_x")).toBe('CREATE DATABASE "task_x"');
    expect(dropDatabaseSql('x"; DROP DATABASE y; --')).toBe(
      'DROP DATABASE IF EXISTS "x""; DROP DATABASE y; --" WITH (FORCE)',
    );
  });
});

describe("runAdminStatement failure", () => {
  test("returns 1 without DATABASE_URL", async () => {
    expect(await runAdminStatement(undefined, "SELECT 1", "create-db")).toBe(1);
  });
  test("returns 1 on an unreachable server and never prints the URL", async () => {
    const errs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errs.push(a.join(" "));
    try {
      const rc = await runAdminStatement(
        "postgres://u:s3cretpw@127.0.0.1:1/db",
        "SELECT 1",
        "drop-db",
      );
      expect(rc).toBe(1);
    } finally {
      console.error = orig;
    }
    expect(errs.join("\n")).not.toContain("s3cretpw");
  });
});
