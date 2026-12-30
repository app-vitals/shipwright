/**
 * task-store/src/limit-task-size-migration.integration.test.ts
 *
 * The 20261229000000_limit_task_size data migration brings stored tasks under
 * the write limits: leak tasks keep their newest examples and full counts,
 * other oversized descriptions are cut in the middle, unknown metadata is left
 * alone, and a second run changes nothing.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import type { Prisma } from "./index.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { assertTaskSize } from "./task-size.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SQL = readFileSync(
  join(
    import.meta.dir,
    "..",
    "prisma",
    "migrations",
    "20261229000000_limit_task_size",
    "migration.sql",
  ),
  "utf8",
);

const LIMIT = 50_000;
const pad = (n: number) => String(n).padStart(6, "0");
const HUMAN_STEPS = [
  "## Human steps",
  "",
  "1. Open each location and identify the credential.",
  "2. Revoke it.",
  "3. Mark this task done.",
].join("\n");

/** A rule task as filed before the caps: every location, no counts. */
function oldRuleTask(n: number) {
  const sessions = Array.from({ length: n }, (_, i) => `session-${pad(i)}`);
  const locations = sessions.map((s, i) => ({
    file: `/home/agent/.claude/projects/example/${s}.jsonl`,
    line: i + 1,
  }));
  return {
    description: [
      "Gitleaks rule `example-rule` matched in Claude Code session transcripts on agent `agent-1`.",
      "",
      `Sessions (${n}): ${sessions.join(", ")}`,
      "Locations (file:line):",
      ...locations.map((l) => `- ${l.file}:${l.line}`),
      "",
      "The matched text is deliberately not recorded here.",
      "",
      HUMAN_STEPS,
    ].join("\n"),
    metadata: {
      leakPatrol: {
        agentId: "agent-1",
        rule: "example-rule",
        firstSeen: "2026-01-01T00:00:00.000Z",
        sessions,
        locations,
      },
    },
  };
}

describeOrSkip("limit_task_size migration (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
  });
  afterEach(async () => {
    await prisma.task.deleteMany();
    await prisma.$disconnect();
  });

  /** Runs the migration file as one script, returning its warnings. */
  async function migrate(): Promise<string[]> {
    const client = new pg.Client({ connectionString: TEST_DB });
    const warnings: string[] = [];
    client.on("notice", (n) => {
      if (n.severity === "WARNING") warnings.push(n.message ?? "");
    });
    await client.connect();
    try {
      await client.query(SQL);
    } finally {
      await client.end();
    }
    return warnings;
  }

  const seed = (
    id: string,
    data: Partial<Prisma.TaskUncheckedCreateInput> = {},
  ) =>
    prisma.task.create({
      data: {
        id,
        accountId: DEFAULT_ACCOUNT_ID,
        title: id,
        status: "blocked",
        assignee: "agent-1",
        ...data,
      },
    });

  const get = (id: string) => prisma.task.findUniqueOrThrow({ where: { id } });

  // biome-ignore lint/suspicious/noExplicitAny: stored JSON under test
  const leakOf = (t: { metadata: unknown }) => (t.metadata as any).leakPatrol;

  it("trims a multi-megabyte leak task, keeping counts and human steps", async () => {
    const n = 30_000;
    const big = oldRuleTask(n);
    expect(big.description.length).toBeGreaterThan(2_000_000);
    await seed("leak", big);

    expect(await migrate()).toEqual([]);

    const t = await get("leak");
    assertTaskSize(t);
    expect([t.status, t.assignee]).toEqual(["blocked", "agent-1"]);
    const leak = leakOf(t);
    expect([leak.sessionCount, leak.locationCount]).toEqual([n, n]);
    expect([leak.agentId, leak.rule, leak.firstSeen]).toEqual([
      "agent-1",
      "example-rule",
      "2026-01-01T00:00:00.000Z",
    ]);
    // Uncapped tasks appended in order: the last entries, newest first.
    const newest = Array.from({ length: 20 }, (_, i) => n - 1 - i);
    expect(leak.sessions).toEqual(newest.map((i) => `session-${pad(i)}`));
    expect(leak.locations.map((l: { line: number }) => l.line)).toEqual(
      newest.map((i) => i + 1),
    );
    const d = t.description as string;
    expect(d.startsWith("Gitleaks rule `example-rule` matched")).toBe(true);
    expect(d).toContain(`Sessions (${n}, 20 shown): session-${pad(n - 1)}, `);
    expect(d).toContain(`Locations (${n} in total, 20 kept as examples`);
    expect(d).toContain(`session-${pad(n - 1)}.jsonl:${n}\n`);
    expect(d).not.toContain(`session-${pad(0)}`);
    expect(d.endsWith(HUMAN_STEPS)).toBe(true);
    expect(d.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(20);
  });

  it("keeps recorded counts and newest-first order on a counted leak task", async () => {
    const sessions = Array.from({ length: 6000 }, (_, i) => `s-${pad(i)}`);
    await seed("env", {
      description: [
        "Env var `EXAMPLE_KEY` appeared in transcripts.",
        "",
        `Sessions (9000, 6000 most recent shown): ${sessions.join(", ")}`,
        "",
        HUMAN_STEPS,
      ].join("\n"),
      metadata: {
        note: "kept",
        leakPatrol: {
          agentId: "agent-1",
          envVar: "EXAMPLE_KEY",
          firstSeen: "2026-01-01T00:00:00.000Z",
          sessionCount: 9000,
          sessions,
          extra: "kept",
        },
      },
    });
    await seed("env-old", {
      metadata: {
        leakPatrol: { agentId: "a", envVar: "K", sessions },
      },
    });

    await migrate();

    const t = await get("env");
    assertTaskSize(t);
    expect(leakOf(t).sessions).toEqual(sessions.slice(0, 20));
    expect([leakOf(t).sessionCount, leakOf(t).extra]).toEqual([9000, "kept"]);
    expect(leakOf(t).locations).toBeUndefined();
    expect((t.metadata as { note: string }).note).toBe("kept");
    expect(t.description).toContain("Sessions (9000, 20 shown): s-000000, ");
    expect(t.description?.endsWith(HUMAN_STEPS)).toBe(true);
    // A null description stays null.
    const old = await get("env-old");
    expect(old.description).toBeNull();
    expect(leakOf(old).sessionCount).toBe(6000);
    expect(leakOf(old).sessions[0]).toBe("s-005999");
    expect(leakOf(old).sessions).toHaveLength(20);
  });

  it("cuts the middle of an ordinary oversized description", async () => {
    const description = `HEAD ${"é😀".repeat(100_000)} TAIL`;
    await seed("plain", { description, metadata: { a: 1 }, status: "done" });

    await migrate();

    const t = await get("plain");
    assertTaskSize(t);
    const d = t.description as string;
    expect(d.startsWith("HEAD é😀")).toBe(true);
    expect(d.endsWith("é😀 TAIL")).toBe(true);
    // The marker is its own paragraph: real newlines, not a literal backslash-n.
    expect(d).toContain(
      "é\n\n[... 151010 characters cut from the middle: this description was over the 50000 character limit ...]\n\n😀",
    );
    expect(d).not.toContain("\\n");
    expect(t.metadata).toEqual({ a: 1 });
    expect([t.status, t.assignee]).toEqual(["done", "agent-1"]);
  });

  it("leaves unknown oversized metadata and logs the task id", async () => {
    const huge = "x".repeat(LIMIT * 2);
    const shapes: Record<string, Prisma.InputJsonValue> = {
      "u-object": { blob: huge },
      "u-array": [huge],
      "u-string": huge,
      "u-scalar-leak": { leakPatrol: huge },
      "u-partial": { leakPatrol: { agentId: "a", sessions: huge } },
      "u-bad-location": {
        leakPatrol: {
          agentId: "a",
          rule: "r",
          sessions: [],
          locations: [huge],
        },
      },
    };
    for (const [id, metadata] of Object.entries(shapes)) {
      await seed(id, { metadata, description: "d".repeat(LIMIT * 2) });
    }

    const warnings = await migrate();

    for (const [id, metadata] of Object.entries(shapes)) {
      const t = await get(id);
      expect(t.metadata).toEqual(metadata as typeof t.metadata);
      expect(t.description?.length).toBeLessThanOrEqual(LIMIT);
      expect(warnings.some((w) => w.includes(`task ${id} `))).toBe(true);
    }
  });

  it("leaves tasks within the limits unchanged, by compact-JSON measure", async () => {
    // jsonb::text is longer than the compact form: spaces after ':' and ','.
    // Separators inside strings must not be discounted.
    const list = Array.from({ length: 3000 }, () => ({ 'k:,"\\': 1 }));
    const base = { list, pad: "" };
    const metadata = {
      list,
      pad: "y".repeat(LIMIT - JSON.stringify(base).length),
    };
    expect(JSON.stringify(metadata).length).toBe(LIMIT);
    await seed("exact", { metadata, description: "😀".repeat(LIMIT) });
    const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT char_length("metadata"::text)::int AS n FROM "Task" WHERE "id" = 'exact'`;
    expect(n).toBeGreaterThan(LIMIT);
    await seed("normal", { description: "hello", metadata: { a: [1, 2] } });
    await seed("nulls");
    await seed("short-leak", oldRuleTask(30));
    // One over the limit is cut.
    await seed("over", { description: "z".repeat(LIMIT + 1) });
    const ids = ["exact", "normal", "nulls", "short-leak"];
    const before = await Promise.all(ids.map(get));

    expect(await migrate()).toEqual([]);

    expect(await Promise.all(ids.map(get))).toEqual(before);
    expect((await get("over")).description?.length).toBeLessThanOrEqual(LIMIT);
  });

  it("gives the same result when run twice", async () => {
    await seed("leak", oldRuleTask(2000));
    await seed("plain", { description: "p".repeat(LIMIT * 3) });
    await seed("unknown", { metadata: { blob: "x".repeat(LIMIT * 2) } });
    await seed("leak-extra", {
      description: oldRuleTask(2000).description,
      metadata: {
        ...oldRuleTask(2000).metadata,
        blob: "x".repeat(LIMIT * 2),
      },
    });
    const all = () => prisma.task.findMany({ orderBy: { id: "asc" } });

    await migrate();
    const once = await all();
    await migrate();

    expect(await all()).toEqual(once);
  });
});
