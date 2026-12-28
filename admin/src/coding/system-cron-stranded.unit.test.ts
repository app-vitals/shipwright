import { describe, expect, it } from "bun:test";
import type { SystemCronItem } from "./admin-ui-system-crons.ts";
import {
  DEFAULT_ACCOUNT_ID,
  detectStranded,
  moveStranded,
} from "./system-cron-stranded.ts";

const cron = (o: Partial<SystemCronItem> = {}): SystemCronItem => ({
  id: "c1",
  name: "C1",
  schedule: "0 9 * * 1",
  timezone: "UTC",
  enabled: true,
  titleTemplate: "t {repo}",
  descriptionTemplate: "d {repo}",
  ...o,
});
const ACCT = { id: "acct-a", name: "Acme" };

describe("detectStranded", () => {
  it("detects one named account with an enabled default cron", () => {
    const r = detectStranded(
      [ACCT],
      [cron(), cron({ id: "c2", enabled: false })],
    );
    expect(r?.target).toEqual(ACCT);
    expect(r?.crons.map((c) => c.id)).toEqual(["c1"]);
  });
  it("is null for two accounts, the default-only account, none, or no enabled cron", () => {
    expect(detectStranded([ACCT, { id: "b", name: "B" }], [cron()])).toBeNull();
    expect(
      detectStranded([{ id: DEFAULT_ACCOUNT_ID, name: "D" }], [cron()]),
    ).toBeNull();
    expect(detectStranded([], [cron()])).toBeNull();
    expect(detectStranded([ACCT], [cron({ enabled: false })])).toBeNull();
  });
});

describe("moveStranded", () => {
  function world(def: SystemCronItem[], tgt: SystemCronItem[]) {
    const store: Record<string, SystemCronItem[]> = {
      default: def,
      "acct-a": tgt,
    };
    const writes: string[] = [];
    return {
      writes,
      f: {
        fetchSystemCrons: async (a: string) => ({
          systemCrons: store[a] ?? [],
        }),
        patchSystemCron: async (id: string, p: unknown, a: string) => {
          writes.push(`patch ${id} ${a} ${JSON.stringify(p)}`);
          return {};
        },
        setSystemCronEnabled: async (id: string, on: boolean, a: string) => {
          writes.push(`${on ? "enable" : "disable"} ${id} ${a}`);
          const c = store[a]?.find((x) => x.id === id);
          if (c) c.enabled = on;
          else store[a]?.push(cron({ id, enabled: on }));
          return {};
        },
        createSystemCron: async (b: Record<string, unknown>, a: string) => {
          writes.push(`create ${b.id} ${a} ${b.enabled}`);
          store[a]?.push(cron({ id: b.id as string }));
          return {};
        },
      },
    };
  }

  it("moves built-ins (same scope) and customs, then is a no-op", async () => {
    const w = world(
      [
        cron({ id: "b", builtIn: true, repoScope: "selected", repos: ["o/r"] }),
        cron({ id: "x" }),
      ],
      [],
    );
    const r = await moveStranded("acct-a", w.f);
    expect(r).toEqual({ moved: ["b", "x"], skipped: [], failed: [] });
    expect(w.writes).toEqual([
      'patch b acct-a {"repoScope":"selected","repos":["o/r"]}',
      "enable b acct-a",
      "disable b default",
      "create x acct-a true",
      "disable x default",
    ]);
    w.writes.length = 0;
    expect(await moveStranded("acct-a", w.f)).toEqual({
      moved: [],
      skipped: [],
      failed: [],
    });
    expect(w.writes).toEqual([]);
  });

  it("skips crons the target already has enabled, only disabling default", async () => {
    const w = world(
      [cron({ id: "b", builtIn: true }), cron({ id: "x" })],
      [cron({ id: "b", builtIn: true }), cron({ id: "x" })],
    );
    expect(await moveStranded("acct-a", w.f)).toEqual({
      moved: [],
      skipped: ["b", "x"],
      failed: [],
    });
    expect(w.writes).toEqual(["disable b default", "disable x default"]);
  });

  it("enables a disabled target custom copy instead of skipping or creating", async () => {
    const w = world([cron({ id: "x" })], [cron({ id: "x", enabled: false })]);
    expect(await moveStranded("acct-a", w.f)).toEqual({
      moved: ["x"],
      skipped: [],
      failed: [],
    });
    expect(w.writes).toEqual(["enable x acct-a", "disable x default"]);
  });

  it("retry after a failed default-disable clears default for a cron the target already holds", async () => {
    const w = world([cron({ id: "x" })], []);
    const disable = w.f.setSystemCronEnabled;
    w.f.setSystemCronEnabled = async (id, on, a) => {
      if (!on && a === "default") throw new Error("boom");
      return disable(id, on, a);
    };
    expect((await moveStranded("acct-a", w.f)).failed).toEqual(["x"]);
    w.f.setSystemCronEnabled = disable;
    w.writes.length = 0;
    expect(await moveStranded("acct-a", w.f)).toEqual({
      moved: [],
      skipped: ["x"],
      failed: [],
    });
    expect(w.writes).toEqual(["disable x default"]);
    w.writes.length = 0;
    expect(await moveStranded("acct-a", w.f)).toEqual({
      moved: [],
      skipped: [],
      failed: [],
    });
  });

  it("reports a failure and leaves default enabled for that cron", async () => {
    const w = world([cron({ id: "x" })], []);
    w.f.createSystemCron = async () => {
      throw new Error("boom");
    };
    const r = await moveStranded("acct-a", w.f);
    expect(r.failed).toEqual(["x"]);
    expect(w.writes).toEqual([]);
  });
});

describe("moveStranded max open tasks", () => {
  it("carries each cron's cap into the target account", async () => {
    const writes: unknown[] = [];
    await moveStranded("acct-a", {
      fetchSystemCrons: async (a: string) => ({
        systemCrons:
          a === DEFAULT_ACCOUNT_ID
            ? [
                cron({ id: "b", builtIn: true, maxOpenTasks: 8 }),
                cron({ id: "x", maxOpenTasks: 9 }),
              ]
            : [],
      }),
      patchSystemCron: async (_id, patch) => writes.push(patch),
      setSystemCronEnabled: async () => ({}),
      createSystemCron: async (body) => writes.push(body),
    });
    expect(writes).toMatchObject([{ maxOpenTasks: 8 }, { maxOpenTasks: 9 }]);
  });
});
