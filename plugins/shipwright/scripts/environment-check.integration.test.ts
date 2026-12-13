import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { runAdminStatement, createDatabaseSql, dropDatabaseSql } from "./environment-check.ts";

// CI provides DATABASE_URL_ADMIN_TEST; local runs may set DATABASE_URL.
const adminUrl = (process.env.DATABASE_URL || process.env.DATABASE_URL_ADMIN_TEST)?.trim();
const suite = adminUrl?.startsWith("postgres") ? describe : describe.skip;

suite("create-db / drop-db against a real Postgres", () => {
  test("creates, tolerates a duplicate create as failure, and drops idempotently", async () => {
    const db = `task_env_check_${Date.now()}`;
    const exists = async () => {
      const sql = new SQL(adminUrl as string);
      try {
        const rows = await sql`SELECT 1 AS one FROM pg_database WHERE datname = ${db}`;
        return rows.length > 0;
      } finally {
        await sql.close();
      }
    };
    try {
      expect(await runAdminStatement(adminUrl, createDatabaseSql(db), "create-db")).toBe(0);
      expect(await exists()).toBe(true);
      expect(await runAdminStatement(adminUrl, createDatabaseSql(db), "create-db")).toBe(1);
    } finally {
      expect(await runAdminStatement(adminUrl, dropDatabaseSql(db), "drop-db")).toBe(0);
    }
    expect(await exists()).toBe(false);
    expect(await runAdminStatement(adminUrl, dropDatabaseSql(db), "drop-db")).toBe(0);
  });
});
