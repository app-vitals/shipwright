import { describe, expect, test } from "bun:test";
import {
  baseDatabaseName,
  buildIntegrationEnv,
  buildTestCommand,
  derivedDatabaseName,
  generateRunId,
  quoteIdent,
  urlForDatabase,
  urlWithParams,
} from "./test-integration-env-lib";

const URL_IN = "postgres://u:p%40ss@db.example:5433/scratch_1?sslmode=require";

describe("baseDatabaseName", () => {
  test("reads the path", () =>
    expect(baseDatabaseName(URL_IN)).toBe("scratch_1"));
  test("undefined when no database in path", () => {
    expect(baseDatabaseName("postgres://u:p@h:5432")).toBeUndefined();
    expect(baseDatabaseName("postgres://u:p@h:5432/")).toBeUndefined();
  });
});

describe("derivedDatabaseName", () => {
  test("appends the suffix", () =>
    expect(derivedDatabaseName("scratch", "ts")).toBe("scratch_ts"));
  test("sanitizes and hashes so distinct bases stay distinct", () => {
    const a = derivedDatabaseName("My-DB", "ts");
    const b = derivedDatabaseName("my_db", "ts");
    expect(a).toMatch(/^my_db_[a-z0-9]+_ts$/);
    expect(a).not.toBe(b);
  });
  test("caps at 63 chars, unique across long names sharing a prefix", () => {
    const p = "x".repeat(70);
    const a = derivedDatabaseName(`${p}a`, "admin");
    const b = derivedDatabaseName(`${p}b`, "admin");
    expect(a.length).toBeLessThanOrEqual(63);
    expect(a.endsWith("_admin")).toBe(true);
    expect(a).not.toBe(b);
  });
  test("empty base falls back", () =>
    expect(derivedDatabaseName("", "ts")).toContain("x"));
});

describe("generateRunId", () => {
  test("is 8 chars of [a-z0-9]", () => {
    for (let i = 0; i < 50; i++) expect(generateRunId()).toMatch(/^[a-z0-9]{8}$/);
  });
  test("is unique across calls", () => {
    expect(new Set(Array.from({ length: 200 }, generateRunId)).size).toBe(200);
  });
});

describe("url building", () => {
  test("urlForDatabase keeps credentials, host, port and query", () => {
    expect(urlForDatabase(URL_IN, "other")).toBe(
      "postgres://u:p%40ss@db.example:5433/other?sslmode=require",
    );
  });
  test("urlWithParams replaces the query", () => {
    expect(urlWithParams(URL_IN, "o", { a: "1" })).toBe(
      "postgres://u:p%40ss@db.example:5433/o?a=1",
    );
    expect(urlWithParams(URL_IN, "o", {})).toBe(
      "postgres://u:p%40ss@db.example:5433/o",
    );
  });
  test("quoteIdent doubles quotes", () =>
    expect(quoteIdent('a"b')).toBe('"a""b"'));
});

describe("buildIntegrationEnv", () => {
  test("sets the variables the integration tests and migrations read", () => {
    const e = buildIntegrationEnv(URL_IN, "ab12cd34");
    expect(e.adminDb).toBe("scratch_1_admin_ab12cd34");
    expect(e.taskStoreDb).toBe("scratch_1_ts_ab12cd34");
    expect(e.testEnv.DATABASE_URL_ADMIN_TEST).toBe(
      "postgres://u:p%40ss@db.example:5433/scratch_1_admin_ab12cd34",
    );
    expect(e.testEnv.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST).toContain(
      "/scratch_1_ts_ab12cd34?connection_limit=5&pool_timeout=20",
    );
    expect(e.testEnv.DATABASE_URL_SHIPWRIGHT_ADMIN).toBe(e.migrate.admin);
    expect(e.testEnv.DATABASE_URL_SHIPWRIGHT_TASK_STORE).toBe(
      e.migrate.taskStore,
    );
  });
  test("default run ids make names differ between runs on the same URL", () => {
    const a = buildIntegrationEnv(URL_IN);
    const b = buildIntegrationEnv(URL_IN);
    expect(a.adminDb).not.toBe(b.adminDb);
    expect(a.taskStoreDb).not.toBe(b.taskStoreDb);
    expect(a.adminDb).toMatch(/^scratch_1_admin_[a-z0-9]{8}$/);
  });
  test("long bases stay <=63 chars, charset [a-z0-9_], keep the run id", () => {
    const e = buildIntegrationEnv(`postgres://u:p@h/${"Long-Base".repeat(20)}`, "zz99zz99");
    for (const n of [e.adminDb, e.taskStoreDb]) {
      expect(n.length).toBeLessThanOrEqual(63);
      expect(n).toMatch(/^[a-z0-9_]+$/);
      expect(n.endsWith("_zz99zz99")).toBe(true);
    }
    expect(e.adminDb).not.toBe(e.taskStoreDb);
  });
  test("different DATABASE_URL names never collide", () => {
    const a = buildIntegrationEnv("postgres://u:p@h/run_a", "aaaaaaaa");
    const b = buildIntegrationEnv("postgres://u:p@h/run_b", "aaaaaaaa");
    expect(
      new Set([a.adminDb, a.taskStoreDb, b.adminDb, b.taskStoreDb]).size,
    ).toBe(4);
  });
  test("errors never echo the URL", () => {
    expect(() => buildIntegrationEnv(undefined)).toThrow("not set");
    expect(() => buildIntegrationEnv("  ")).toThrow("not set");
    expect(() => buildIntegrationEnv("postgres://u:secret@h/")).toThrow(
      "scratch database",
    );
    try {
      buildIntegrationEnv("not a url secret");
    } catch (e) {
      expect((e as Error).message).not.toContain("secret");
    }
  });
});

describe("buildTestCommand", () => {
  test("runs the integration files with no extra arguments", () =>
    expect(buildTestCommand([])).toEqual([
      "bun",
      "test",
      ".integration.test.ts",
    ]));
  test("passes extra arguments through, in order", () =>
    expect(
      buildTestCommand(["--coverage", "--coverage-dir=coverage/integration"]),
    ).toEqual([
      "bun",
      "test",
      ".integration.test.ts",
      "--coverage",
      "--coverage-dir=coverage/integration",
    ]));
});
