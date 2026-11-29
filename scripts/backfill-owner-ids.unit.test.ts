import { describe, expect, it } from "bun:test";
import {
  type BackfillStore,
  type OwnerResolver,
  type Principal,
  parseArgs,
  parseOverrides,
  runBackfill,
  formatReport,
  TABLES,
  type Table,
} from "./backfill-owner-ids.ts";
import {
  KNOWN_PRINCIPALS,
  MEMBER_ID,
  NOREPLY_EMAIL,
  TASK_ROWS,
  SESSION_ROWS,
  DOCUMENT_ROWS,
} from "./fixtures/owner-backfill-fixtures.ts";

const resolver: OwnerResolver = async (email) =>
  KNOWN_PRINCIPALS[email] ?? null;

/** In-memory store over the fixture rows: models `owner`-grouped reads and `ownerId IS NULL` updates. */
function memStore() {
  const rows: Record<
    Table,
    Array<{
      owner: string | null;
      ownerId: string | null;
      ownerType: string | null;
    }>
  > = {
    Task: TASK_ROWS.map((r) => ({
      owner: r.owner,
      ownerId: null,
      ownerType: null,
    })),
    Session: SESSION_ROWS.map((r) => ({
      owner: r.owner,
      ownerId: null,
      ownerType: null,
    })),
    PlanDocument: DOCUMENT_ROWS.map((r) => ({
      owner: r.owner,
      ownerId: null,
      ownerType: null,
    })),
  };
  const store: BackfillStore = {
    async pendingOwners(table) {
      const counts = new Map<string, number>();
      for (const r of rows[table]) {
        if (r.owner !== null && r.ownerId === null)
          counts.set(r.owner, (counts.get(r.owner) ?? 0) + 1);
      }
      return [...counts].map(([owner, count]) => ({ owner, count }));
    },
    async nullOwnerCount(table) {
      return rows[table].filter((r) => r.owner === null).length;
    },
    async apply(table, owner, p: Principal) {
      let n = 0;
      for (const r of rows[table]) {
        if (r.owner === owner && r.ownerId === null) {
          r.ownerId = p.id;
          r.ownerType = p.type;
          n++;
        }
      }
      return n;
    },
  };
  return { store, rows };
}

describe("parseArgs", () => {
  it("parses --dry-run and --overrides", () => {
    expect(parseArgs([])).toEqual({ dryRun: false, overrides: null });
    expect(parseArgs(["--dry-run", "--overrides", "o.json"])).toEqual({
      dryRun: true,
      overrides: "o.json",
    });
  });
  it("rejects unknown flags and a missing overrides value", () => {
    expect(() => parseArgs(["--nope"])).toThrow(/unknown argument/);
    expect(() => parseArgs(["--overrides"])).toThrow(/requires a path/);
  });
});

describe("parseOverrides", () => {
  it("normalizes email keys to lowercase and validates the type", () => {
    const m = parseOverrides(
      JSON.stringify({
        [NOREPLY_EMAIL.toUpperCase()]: { id: "x1", type: "user" },
      }),
    );
    expect(m.get(NOREPLY_EMAIL)).toEqual({ id: "x1", type: "user" });
    expect(() =>
      parseOverrides(JSON.stringify({ "a@b.co": { id: "x", type: "team" } })),
    ).toThrow(/type/);
    expect(() =>
      parseOverrides(JSON.stringify({ "a@b.co": { type: "user" } })),
    ).toThrow(/id/);
    expect(() => parseOverrides("[]")).toThrow(/object/);
  });
});

describe("runBackfill mapping", () => {
  it("maps mixed-case emails to one principal and leaves unmapped null", async () => {
    const { store, rows } = memStore();
    const report = await runBackfill({
      store,
      resolve: resolver,
      dryRun: false,
    });

    const task = rows.Task;
    expect(task[0]?.ownerId).toBe(MEMBER_ID); // Dev.User@Example.com
    expect(task[1]?.ownerId).toBe(MEMBER_ID); // dev.user@example.com
    expect(task[0]?.ownerType).toBe("user");
    expect(task[3]?.ownerId).toBeNull(); // noreply, unmapped
    expect(task[5]?.ownerId).toBeNull(); // ghost
    expect(task[6]?.ownerId).toBeNull(); // null owner untouched

    expect(report.tables.Task.updated).toBe(3);
    expect(report.tables.Task.nullOwnerRows).toBe(3);
    expect(report.tables.Task.unmapped).toEqual([
      { owner: NOREPLY_EMAIL, count: 2 },
      { owner: "ghost@elsewhere.test", count: 1 },
    ]);
    expect(report.tables.Session.updated).toBe(1);
    expect(report.tables.PlanDocument.updated).toBe(1);
  });

  it("dry-run reports unmapped values with row counts and writes nothing", async () => {
    const { store, rows } = memStore();
    const report = await runBackfill({
      store,
      resolve: resolver,
      dryRun: true,
    });
    for (const t of TABLES) {
      expect(rows[t].every((r) => r.ownerId === null)).toBe(true);
    }
    expect(report.dryRun).toBe(true);
    expect(report.tables.Task.updated).toBe(0);
    expect(report.tables.Task.wouldUpdate).toBe(3);
    expect(report.tables.Task.unmapped.map((u) => u.count)).toEqual([2, 1]);
    const text = formatReport(report);
    expect(text).toContain("Task");
    expect(text).toContain(NOREPLY_EMAIL);
    expect(text).toContain("2 rows");
    expect(text).toContain("DRY RUN");
  });

  it("is idempotent: a second apply updates nothing", async () => {
    const { store } = memStore();
    await runBackfill({ store, resolve: resolver, dryRun: false });
    const again = await runBackfill({
      store,
      resolve: resolver,
      dryRun: false,
    });
    for (const t of TABLES) expect(again.tables[t].updated).toBe(0);
  });

  it("overrides win over lookup and can map a noreply email", async () => {
    const { store, rows } = memStore();
    const overrides = parseOverrides(
      JSON.stringify({
        [NOREPLY_EMAIL]: { id: "agent-9", type: "agent" },
        "dev.user@example.com": { id: "forced", type: "user" },
      }),
    );
    const report = await runBackfill({
      store,
      resolve: resolver,
      overrides,
      dryRun: false,
    });
    expect(rows.Task[3]?.ownerId).toBe("agent-9");
    expect(rows.Task[3]?.ownerType).toBe("agent");
    expect(rows.Task[0]?.ownerId).toBe("forced");
    expect(report.tables.Task.unmapped).toEqual([
      { owner: "ghost@elsewhere.test", count: 1 },
    ]);
  });

  it("looks each distinct normalized email up once", async () => {
    const { store } = memStore();
    const calls: string[] = [];
    await runBackfill({
      store,
      resolve: async (e) => {
        calls.push(e);
        return KNOWN_PRINCIPALS[e] ?? null;
      },
      dryRun: false,
    });
    expect(new Set(calls).size).toBe(calls.length);
    expect(calls).toContain("dev.user@example.com");
  });
});
