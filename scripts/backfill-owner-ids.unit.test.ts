import { describe, expect, it } from "bun:test";
import {
  type BackfillStore,
  formatReport,
  formatVerifyReport,
  type OwnerPairRow,
  type OwnerResolver,
  type Principal,
  parseArgs,
  parseOverrides,
  runBackfill,
  runVerify,
} from "./backfill-owner-ids.ts";
import {
  KNOWN_PRINCIPALS,
  MEMBER_ID,
  NOREPLY_EMAIL,
  SESSION_ROWS,
} from "./fixtures/owner-backfill-fixtures.ts";

const resolver: OwnerResolver = async (email) =>
  KNOWN_PRINCIPALS[email] ?? null;

interface MemRow {
  owner: string | null;
  ownerId: string | null;
  ownerType: string | null;
}

/** In-memory Session store: `owner`-grouped reads and `ownerId IS NULL` updates. */
function memStore(initial?: MemRow[]) {
  const rows: MemRow[] =
    initial ??
    SESSION_ROWS.map((r) => ({
      owner: r.owner,
      ownerId: null,
      ownerType: null,
    }));
  const store: BackfillStore = {
    async pendingOwners() {
      const counts = new Map<string, number>();
      for (const r of rows) {
        if (r.owner !== null && r.ownerId === null)
          counts.set(r.owner, (counts.get(r.owner) ?? 0) + 1);
      }
      return [...counts].map(([owner, count]) => ({ owner, count }));
    },
    async nullOwnerCount() {
      return rows.filter((r) => r.owner === null).length;
    },
    async apply(owner, p: Principal) {
      let n = 0;
      for (const r of rows) {
        if (r.owner === owner && r.ownerId === null) {
          r.ownerId = p.id;
          r.ownerType = p.type;
          n++;
        }
      }
      return n;
    },
    async ownerPairs() {
      const m = new Map<string, OwnerPairRow>();
      for (const r of rows) {
        if (r.ownerId === null && r.ownerType === null) continue;
        const k = JSON.stringify([r.owner, r.ownerId, r.ownerType]);
        const e = m.get(k);
        if (e) e.count++;
        else m.set(k, { ...r, count: 1 });
      }
      return [...m.values()];
    },
  };
  return { store, rows };
}

describe("parseArgs", () => {
  it("parses --dry-run, --verify and --overrides", () => {
    expect(parseArgs([])).toEqual({
      dryRun: false,
      verify: false,
      overrides: null,
    });
    expect(parseArgs(["--dry-run", "--overrides", "o.json"])).toEqual({
      dryRun: true,
      verify: false,
      overrides: "o.json",
    });
    expect(parseArgs(["--verify"]).verify).toBe(true);
  });
  it("rejects unknown flags, a missing overrides value and verify with dry-run", () => {
    expect(() => parseArgs(["--nope"])).toThrow(/unknown argument/);
    expect(() => parseArgs(["--overrides"])).toThrow(/requires a path/);
    expect(() => parseArgs(["--verify", "--dry-run"])).toThrow(/exclusive/);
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
    expect(rows[0]?.ownerId).toBe(MEMBER_ID); // Dev.User@Example.com
    expect(rows[1]?.ownerId).toBe(MEMBER_ID);
    expect(rows[0]?.ownerType).toBe("user");
    expect(rows[3]?.ownerId).toBeNull(); // noreply, unmapped
    expect(rows[5]?.ownerId).toBeNull(); // ghost
    expect(rows[6]?.ownerId).toBeNull(); // null owner untouched
    expect(report.updated).toBe(3);
    expect(report.nullOwnerRows).toBe(2);
    expect(report.unmapped).toEqual([
      { owner: NOREPLY_EMAIL, count: 2 },
      { owner: "ghost@elsewhere.test", count: 1 },
    ]);
  });

  it("dry-run reports unmapped values with row counts and writes nothing", async () => {
    const { store, rows } = memStore();
    const report = await runBackfill({
      store,
      resolve: resolver,
      dryRun: true,
    });
    expect(rows.every((r) => r.ownerId === null)).toBe(true);
    expect(report.updated).toBe(0);
    expect(report.wouldUpdate).toBe(3);
    expect(report.unmapped.map((u) => u.count)).toEqual([2, 1]);
    const text = formatReport(report);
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
    expect(again.updated).toBe(0);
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
    expect(rows[3]?.ownerId).toBe("agent-9");
    expect(rows[3]?.ownerType).toBe("agent");
    expect(rows[0]?.ownerId).toBe("forced");
    expect(report.unmapped).toEqual([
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

describe("runVerify", () => {
  const row = (
    owner: string | null,
    ownerId: string | null,
    ownerType: string | null,
  ): MemRow => ({ owner, ownerId, ownerType });

  it("is ok and writes nothing when everything agrees", async () => {
    const { store, rows } = memStore([
      row("Dev.User@example.com", MEMBER_ID, "user"),
      row(null, null, null),
    ]);
    const before = JSON.stringify(rows);
    const r = await runVerify({ store, resolve: resolver });
    expect(r.ok).toBe(true);
    expect(JSON.stringify(rows)).toBe(before);
  });

  it("lists email-without-id grouped by email", async () => {
    const { store } = memStore([
      row("ghost@elsewhere.test", null, null),
      row("ghost@elsewhere.test", null, null),
    ]);
    const r = await runVerify({ store, resolve: resolver });
    expect(r.ok).toBe(false);
    expect(r.missingId).toEqual([{ owner: "ghost@elsewhere.test", count: 2 }]);
    expect(formatVerifyReport(r)).toContain("ghost@elsewhere.test  (2 rows)");
  });

  it("lists ids that differ from the principal, except override entries", async () => {
    const rows = [
      row("dev.user@example.com", "stale", "user"),
      row("ghost@elsewhere.test", "orphan", "user"),
      row(NOREPLY_EMAIL, "hand", "user"),
    ];
    const overrides = parseOverrides(
      JSON.stringify({ [NOREPLY_EMAIL]: { id: "hand", type: "user" } }),
    );
    const r = await runVerify({
      store: memStore(rows).store,
      resolve: resolver,
      overrides,
    });
    expect(r.principalMismatches).toEqual([
      {
        owner: "dev.user@example.com",
        ownerId: "stale",
        expectedId: MEMBER_ID,
        count: 1,
      },
      {
        owner: "ghost@elsewhere.test",
        ownerId: "orphan",
        expectedId: null,
        count: 1,
      },
    ]);
    expect(r.ok).toBe(false);
  });

  it("lists id/type mismatches", async () => {
    const r = await runVerify({
      store: memStore([
        row("dev.user@example.com", MEMBER_ID, null),
        row("second@example.com", null, "user"),
        row("dev.user@example.com", MEMBER_ID, "agent"),
        row("dev.user@example.com", MEMBER_ID, "team"),
      ]).store,
      resolve: resolver,
    });
    expect(r.typeMismatches.map((m) => m.reason)).toEqual([
      "ownerId set without ownerType",
      "ownerType set without ownerId",
      "ownerType differs from the principal's type (user)",
      "ownerType is not user or agent",
    ]);
    expect(r.ok).toBe(false);
  });
});
