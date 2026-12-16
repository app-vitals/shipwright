/**
 * admin/src/coding/system-cron-scheduler.unit.test.ts
 * SystemCronScheduler.tick() (SCR-1.3) against an in-memory task-store
 * double, a scripted lookup-App lister and an injected clock:
 *   - the seed rule: a never-fired definition's baseline is its enable time
 *   - catch-up: only the latest due slot fires; earlier missed slots are skipped
 *   - the lookup App is consulted once per tick, only when a slot is due;
 *     unconfigured → the account's agent-covered repos are used instead
 *   - archived repos are dropped; lister errors propagate and record nothing
 *   - a failing fire records nothing; the latest slot is retried next tick,
 *     without affecting other definitions
 */

import { describe, expect, it } from "bun:test";
import {
  createHttpSystemCronStore,
  type LookupRepositoryLister,
  type SystemCronDefinitionView,
  SystemCronScheduler,
  type SystemCronStore,
} from "./system-cron-scheduler.ts";

interface FireCall {
  id: string;
  accountId: string;
  scheduledFor: string;
  repos: string[];
}

/** In-memory task-store: claims slots exactly once, like the real /fire. */
class FakeStore implements SystemCronStore {
  defs: SystemCronDefinitionView[] = [];
  claimed = new Map<string, Set<string>>();
  fires: FireCall[] = [];
  failFire?: (call: FireCall) => boolean;
  failLastTrigger = new Set<string>();
  lastTriggerAccounts: string[] = [];

  async listEnabled() {
    return this.defs.filter((d) => d.enabled);
  }

  async lastTrigger(id: string, accountId: string) {
    this.lastTriggerAccounts.push(accountId);
    if (this.failLastTrigger.has(id)) throw new Error("last-trigger 500");
    const slots = [...(this.claimed.get(id) ?? [])].sort();
    return slots.at(-1) ?? null;
  }

  async fire(
    id: string,
    accountId: string,
    scheduledFor: string,
    repos: string[],
  ) {
    const call = { id, accountId, scheduledFor, repos };
    this.fires.push(call);
    if (this.failFire?.(call)) throw new Error("fire 500");
    const set = this.claimed.get(id) ?? new Set<string>();
    this.claimed.set(id, set);
    if (set.has(scheduledFor)) return { claimed: false, taskIds: [] };
    set.add(scheduledFor);
    return { claimed: true, taskIds: repos.map((r) => `${id}:${r}`) };
  }
}

const COVER_ALL = async () => [
  "acme/widgets",
  "acme/gadgets",
  "acme/old",
  "beta/app",
  "one/x",
  "two/y",
  "two/z",
  "two/old",
];

function lister(
  result:
    | { configured: boolean; repos: { fullName: string; archived: boolean }[] }
    | Error,
): LookupRepositoryLister & { calls: number; accounts: (string | null)[] } {
  const l = {
    calls: 0,
    accounts: [] as (string | null)[],
    async listRepositories(accountId?: string | null) {
      l.calls++;
      l.accounts.push(accountId ?? null);
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return l;
}

const REPOS = {
  configured: true,
  repos: [
    { fullName: "acme/widgets", archived: false },
    { fullName: "acme/old", archived: true },
    { fullName: "acme/gadgets", archived: false },
  ],
};

function def(
  over: Partial<SystemCronDefinitionView> = {},
): SystemCronDefinitionView {
  return {
    id: "docs-freshness",
    schedule: "0 7 * * *",
    timezone: "UTC",
    enabled: true,
    enabledAt: "2026-11-10T12:00:00.000Z",
    updatedAt: "2026-11-10T12:00:00.000Z",
    accountId: "acct-1",
    ...over,
  };
}

function setup(
  now: string,
  lookup = lister(REPOS),
  coveredRepos: (accountId: string) => Promise<string[]> = COVER_ALL,
) {
  const store = new FakeStore();
  const clock = { current: new Date(now) };
  const logs: string[] = [];
  const errors: string[] = [];
  const scheduler = new SystemCronScheduler({
    store,
    lookup,
    coveredRepos,
    clock: { now: () => clock.current },
    log: (m) => logs.push(m),
    error: (m) => errors.push(String(m)),
  });
  return { store, clock, scheduler, lookup, logs, errors };
}

describe("SystemCronScheduler — seed rule (never-fired definition)", () => {
  it("baseline is the enable time: no backlog, first fire is the first slot after enabling", async () => {
    // Created long ago, enabled at 2026-11-14 07:30 — the 07:00 slot that
    // day (and every earlier one) is before enabling and must never fire.
    const { store, clock, scheduler, lookup } = setup("2026-11-14T07:31:00Z");
    store.defs = [
      def({
        enabledAt: "2026-11-14T07:30:00.000Z",
        updatedAt: "2026-11-14T07:30:00.000Z",
      }),
    ];

    expect((await scheduler.tick()).status).toBe("idle");
    expect(store.fires).toEqual([]);
    expect(lookup.calls).toBe(0);

    clock.current = new Date("2026-11-15T07:00:20Z");
    await scheduler.tick();
    expect(store.fires.map((f) => f.scheduledFor)).toEqual([
      "2026-11-15T07:00:00.000Z",
    ]);
  });

  it("a slot exactly at the enable instant does not fire", async () => {
    const { store, scheduler } = setup("2026-11-14T07:05:00Z");
    store.defs = [def({ enabledAt: "2026-11-14T07:00:00.000Z" })];
    await scheduler.tick();
    expect(store.fires).toEqual([]);
  });

  it("falls back to updatedAt when an enabled definition has no enabledAt", async () => {
    const { store, scheduler } = setup("2026-11-14T07:05:00Z");
    store.defs = [
      def({ enabledAt: null, updatedAt: "2026-11-13T08:00:00.000Z" }),
    ];
    await scheduler.tick();
    expect(store.fires.map((f) => f.scheduledFor)).toEqual([
      "2026-11-14T07:00:00.000Z",
    ]);
  });
});

describe("SystemCronScheduler — catch-up", () => {
  it("fires only the latest of several due slots; earlier missed slots are not replayed", async () => {
    const { store, scheduler, lookup } = setup("2026-11-14T07:00:05Z");
    store.defs = [def()];
    store.claimed.set("docs-freshness", new Set(["2026-11-11T07:00:00.000Z"]));

    const result = await scheduler.tick();
    expect(result.status).toBe("fired");
    expect(store.fires.map((f) => f.scheduledFor)).toEqual([
      "2026-11-14T07:00:00.000Z",
    ]);
    expect(store.fires[0].repos).toEqual(["acme/widgets", "acme/gadgets"]);
    expect(lookup.calls).toBe(1);

    // Next tick: the baseline advanced to the fired slot, nothing is due.
    await scheduler.tick();
    expect(store.fires).toHaveLength(1);
    expect(lookup.calls).toBe(1);
  });

  it("a re-enabled definition doesn't replay its disabled period", async () => {
    const { store, scheduler } = setup("2026-11-20T07:30:00Z");
    store.defs = [def({ enabledAt: "2026-11-19T12:00:00.000Z" })];
    store.claimed.set("docs-freshness", new Set(["2026-11-11T07:00:00.000Z"]));
    await scheduler.tick();
    expect(store.fires.map((f) => f.scheduledFor)).toEqual([
      "2026-11-20T07:00:00.000Z",
    ]);
  });

  it("two schedulers on one store claim the latest slot once (the store dedupes)", async () => {
    const shared = setup("2026-11-14T07:00:05Z");
    shared.store.defs = [def({ enabledAt: "2026-11-12T08:00:00.000Z" })];
    const other = new SystemCronScheduler({
      store: shared.store,
      lookup: lister(REPOS),
      coveredRepos: COVER_ALL,
      clock: { now: () => shared.clock.current },
      log: () => {},
      error: () => {},
    });
    const [a, b] = await Promise.all([shared.scheduler.tick(), other.tick()]);
    const claimed = [...a.fired, ...b.fired].filter((f) => f.claimed);
    expect(claimed.map((f) => f.scheduledFor)).toEqual([
      "2026-11-14T07:00:00.000Z",
    ]);
  });

  it("fetches repos once per tick across every due definition", async () => {
    const { store, scheduler, lookup } = setup("2026-11-14T07:00:05Z");
    store.defs = [
      def({ enabledAt: "2026-11-13T08:00:00.000Z" }),
      def({
        id: "test-readiness",
        schedule: "0 6 * * *",
        enabledAt: "2026-11-13T08:00:00.000Z",
      }),
    ];
    await scheduler.tick();
    expect(lookup.calls).toBe(1);
    expect(store.fires.map((f) => `${f.id}@${f.scheduledFor}`)).toEqual([
      "docs-freshness@2026-11-14T07:00:00.000Z",
      "test-readiness@2026-11-14T06:00:00.000Z",
    ]);
  });
});

describe("SystemCronScheduler — lookup App and errors", () => {
  it("an unconfigured lookup App falls back to agent-covered repos and still fires", async () => {
    const { store, scheduler } = setup(
      "2026-11-14T07:00:05Z",
      lister({ configured: false, repos: [] }),
      async () => ["acme/widgets", "acme/old"],
    );
    store.defs = [def()];
    const result = await scheduler.tick();
    expect(result.status).toBe("fired");
    expect(store.fires.map((f) => f.repos)).toEqual([
      ["acme/widgets", "acme/old"],
    ]);
  });

  it("skips (not rejects) the tick when the lister fails, recording nothing", async () => {
    const { store, scheduler, logs } = setup(
      "2026-11-14T07:00:05Z",
      lister(new Error("GitHub 502")),
    );
    store.defs = [def()];
    const result = await scheduler.tick();
    expect(result.status).toBe("skipped-unconfigured");
    expect(store.fires).toEqual([]);
    expect(logs.some((l) => l.includes("GitHub 502"))).toBe(true);
  });

  it("claims the slot with no repos when every visible repo is archived", async () => {
    const { store, scheduler } = setup(
      "2026-11-14T07:00:05Z",
      lister({
        configured: true,
        repos: [{ fullName: "acme/old", archived: true }],
      }),
    );
    store.defs = [def()];
    expect((await scheduler.tick()).status).toBe("fired");
    expect(store.fires.map((f) => f.repos)).toEqual([[]]);
  });

  it("a failed fire records nothing, doesn't block other definitions, and retries next tick", async () => {
    const { store, scheduler, errors } = setup("2026-11-14T07:00:05Z");
    store.defs = [
      def({ enabledAt: "2026-11-11T08:00:00.000Z" }),
      def({
        id: "test-readiness",
        schedule: "0 6 * * *",
        enabledAt: "2026-11-13T08:00:00.000Z",
      }),
    ];
    store.failFire = (c) => c.id === "docs-freshness";

    const result = await scheduler.tick();
    expect(result.fired.map((f) => `${f.cronId}@${f.scheduledFor}`)).toEqual([
      "test-readiness@2026-11-14T06:00:00.000Z",
    ]);
    expect(result.errors.map((e) => e.cronId)).toEqual(["docs-freshness"]);
    expect(errors).toHaveLength(1);

    // The failed slot was not recorded, so the next tick retries the latest.
    store.failFire = undefined;
    await scheduler.tick();
    expect([...(store.claimed.get("docs-freshness") ?? [])]).toEqual([
      "2026-11-14T07:00:00.000Z",
    ]);
  });

  it("skips a definition whose last-trigger read or schedule fails, and runs the rest", async () => {
    const { store, scheduler } = setup("2026-11-14T07:00:05Z");
    store.defs = [
      def({ id: "bad-schedule", schedule: "nope nope" }),
      def({ id: "bad-read" }),
      def({ id: "good", enabledAt: "2026-11-13T08:00:00.000Z" }),
    ];
    store.failLastTrigger.add("bad-read");
    const result = await scheduler.tick();
    expect(store.fires.map((f) => f.id)).toEqual(["good"]);
    expect(result.errors.map((e) => e.cronId).sort()).toEqual([
      "bad-read",
      "bad-schedule",
    ]);
  });

  it("does not overlap: a tick while one is in flight returns busy", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const store = new FakeStore();
    store.defs = [def()];
    const slowStore: SystemCronStore = {
      listEnabled: async () => {
        await gate;
        return store.listEnabled();
      },
      lastTrigger: (id, a) => store.lastTrigger(id, a),
      fire: (id, a, s, r) => store.fire(id, a, s, r),
    };
    const scheduler = new SystemCronScheduler({
      store: slowStore,
      lookup: lister(REPOS),
      coveredRepos: COVER_ALL,
      clock: { now: () => new Date("2026-11-14T07:00:05Z") },
      log: () => {},
      error: () => {},
    });
    const first = scheduler.tick();
    expect((await scheduler.tick()).status).toBe("busy");
    release();
    expect((await first).status).toBe("fired");
  });
});

describe("SystemCronScheduler — per-definition repo selection (CRS-1.2)", () => {
  const NOW = "2026-11-14T07:00:05Z";
  const fresh = { enabledAt: "2026-11-13T08:00:00.000Z" };

  it("'all' fires for every unarchived repo, as before", async () => {
    const { store, scheduler } = setup(NOW);
    store.defs = [def({ ...fresh, repoScope: "all", repos: [] })];
    await scheduler.tick();
    expect(store.fires.map((f) => f.repos)).toEqual([
      ["acme/widgets", "acme/gadgets"],
    ]);
  });

  it("'selected' fires only for selected repos still present and unarchived", async () => {
    const { store, scheduler } = setup(NOW);
    store.defs = [
      def({
        ...fresh,
        repoScope: "selected",
        repos: ["acme/gadgets", "acme/old", "acme/gone"],
      }),
    ];
    await scheduler.tick();
    expect(store.fires.map((f) => f.repos)).toEqual([["acme/gadgets"]]);
  });

  it("an empty intersection still claims that definition's slot with no repos", async () => {
    const { store, scheduler, logs } = setup(NOW);
    store.defs = [
      def({ ...fresh, repoScope: "selected", repos: ["acme/old"] }),
      def({ id: "other", schedule: "0 6 * * *", ...fresh }),
    ];
    const result = await scheduler.tick();
    expect(result.status).toBe("fired");
    expect(result.errors).toEqual([]);
    expect(store.fires.map((f) => [f.id, f.repos.length])).toEqual([
      ["docs-freshness", 0],
      ["other", 2],
    ]);
    expect(logs).toEqual([
      expect.stringContaining("fired docs-freshness"),
      expect.stringContaining("fired other"),
    ]);
  });

  it("mixed definitions each get their own repo list", async () => {
    const { store, scheduler } = setup(NOW);
    store.defs = [
      def({ ...fresh, repoScope: "selected", repos: ["acme/widgets"] }),
      def({ id: "everyone", schedule: "0 6 * * *", ...fresh }),
    ];
    await scheduler.tick();
    expect(store.fires.map((f) => [f.id, f.repos])).toEqual([
      ["docs-freshness", ["acme/widgets"]],
      ["everyone", ["acme/widgets", "acme/gadgets"]],
    ]);
  });

  it("a selected cron over an archived-only listing claims with no repos", async () => {
    const { store, scheduler } = setup(
      NOW,
      lister({
        configured: true,
        repos: [{ fullName: "acme/old", archived: true }],
      }),
    );
    store.defs = [
      def({ ...fresh, repoScope: "selected", repos: ["acme/old"] }),
    ];
    expect((await scheduler.tick()).status).toBe("fired");
    expect(store.fires.map((f) => f.repos)).toEqual([[]]);
  });
});

describe("createHttpSystemCronStore", () => {
  function recorder(responses: Response[]) {
    const calls: { url: string; init?: RequestInit }[] = [];
    return {
      calls,
      fetch: async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        const next = responses.shift();
        if (!next) throw new Error("unexpected call");
        return next;
      },
    };
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  it("lists enabled definitions, reads last-trigger and fires with the admin token", async () => {
    const rec = recorder([
      json({ systemCrons: [def()] }),
      json({ scheduledFor: "2026-11-13T07:00:00.000Z" }),
      json({ claimed: true, taskIds: ["a"] }, 201),
      json({ claimed: false, taskIds: [] }, 200),
    ]);
    const store = createHttpSystemCronStore({
      url: "http://ts.test",
      adminToken: "tok",
      fetch: rec.fetch,
    });
    expect(await store.listEnabled()).toEqual([def()]);
    expect(await store.lastTrigger("docs-freshness", "acct-1")).toBe(
      "2026-11-13T07:00:00.000Z",
    );
    expect(
      await store.fire("docs-freshness", "acct-1", "2026-11-14T07:00:00.000Z", [
        "acme/widgets",
      ]),
    ).toEqual({ claimed: true, taskIds: ["a"] });
    expect(
      (
        await store.fire(
          "docs-freshness",
          "acct-1",
          "2026-11-14T07:00:00.000Z",
          ["a/b"],
        )
      ).claimed,
    ).toBe(false);

    expect(rec.calls.map((c) => c.url)).toEqual([
      "http://ts.test/system-crons?enabled=true",
      "http://ts.test/system-crons/docs-freshness/last-trigger?accountId=acct-1",
      "http://ts.test/system-crons/docs-freshness/fire?accountId=acct-1",
      "http://ts.test/system-crons/docs-freshness/fire?accountId=acct-1",
    ]);
    const fireInit = rec.calls[2].init;
    expect(fireInit?.method).toBe("POST");
    expect(JSON.parse(String(fireInit?.body))).toEqual({
      scheduledFor: "2026-11-14T07:00:00.000Z",
      repos: ["acme/widgets"],
    });
    for (const c of rec.calls) {
      expect(new Headers(c.init?.headers).get("Authorization")).toBe(
        "Bearer tok",
      );
    }
  });

  it("throws on any non-2xx (a disabled definition's 409 included)", async () => {
    const rec = recorder([
      json({ error: "boom" }, 500),
      json({ error: "nf" }, 404),
      json({ error: "disabled" }, 409),
    ]);
    const store = createHttpSystemCronStore({
      url: "http://ts.test",
      adminToken: "tok",
      fetch: rec.fetch,
    });
    await expect(store.listEnabled()).rejects.toThrow("500");
    await expect(store.lastTrigger("x", "acct-1")).rejects.toThrow("404");
    await expect(
      store.fire("x", "acct-1", "2026-11-14T07:00:00Z", ["a/b"]),
    ).rejects.toThrow("409");
  });
});

describe("SystemCronScheduler — account on every call", () => {
  it("passes the definition's accountId to lastTrigger and fire", async () => {
    const { store, scheduler } = setup("2026-11-14T07:00:05Z");
    store.defs = [def({ accountId: "acct-9" })];
    await scheduler.tick();
    expect(store.lastTriggerAccounts).toEqual(["acct-9"]);
    expect(store.fires.map((f) => f.accountId)).toEqual(["acct-9"]);
  });

  it("skips and logs a definition with no accountId, calling nothing", async () => {
    const logs: string[] = [];
    const store = new FakeStore();
    store.defs = [def({ accountId: null })];
    const scheduler = new SystemCronScheduler({
      store,
      lookup: lister(REPOS),
      coveredRepos: COVER_ALL,
      clock: { now: () => new Date("2026-11-14T07:00:05Z") },
      log: (m) => logs.push(m),
    });
    const result = await scheduler.tick();
    expect(result.status).toBe("idle");
    expect(store.lastTriggerAccounts).toEqual([]);
    expect(store.fires).toEqual([]);
    expect(logs.join("\n")).toMatch(/docs-freshness.*no accountId/);
  });
});

describe("SystemCronScheduler — per-account listing (CRS-2.2)", () => {
  type Listing = {
    configured: boolean;
    repos: { fullName: string; archived: boolean }[];
  };
  const perAccount = (map: Record<string, Listing>) => {
    const l = {
      accounts: [] as (string | null)[],
      async listRepositories(accountId?: string | null) {
        l.accounts.push(accountId ?? null);
        return map[accountId ?? ""] ?? { configured: false, repos: [] };
      },
    };
    return l;
  };
  const repo = (fullName: string) => ({ fullName, archived: false });
  const due = { enabledAt: "2026-11-13T08:00:00.000Z" };

  it("fires each definition against its own account's listing, one call per account", async () => {
    const lookup = perAccount({
      a1: { configured: true, repos: [repo("one/x")] },
      a2: { configured: true, repos: [repo("two/y"), repo("two/z")] },
    });
    const { store, scheduler } = setup("2026-11-14T07:00:05Z", lookup as never);
    store.defs = [
      def({ id: "c1", accountId: "a1", ...due }),
      def({ id: "c2", accountId: "a2", ...due }),
      def({ id: "c3", accountId: "a1", ...due }),
    ];
    const result = await scheduler.tick();
    expect(result.status).toBe("fired");
    expect(lookup.accounts.sort()).toEqual(["a1", "a2"]);
    const reposOf = (id: string) => store.fires.find((f) => f.id === id)?.repos;
    expect(reposOf("c1")).toEqual(["one/x"]);
    expect(reposOf("c2")).toEqual(["two/y", "two/z"]);
    expect(reposOf("c3")).toEqual(["one/x"]);
  });

  it("an account without the lookup App uses its own agent repos; others use the listing", async () => {
    const lookup = perAccount({
      a1: { configured: true, repos: [repo("one/x")] },
    });
    const { store, scheduler } = setup(
      "2026-11-14T07:00:05Z",
      lookup as never,
      async (acct) => (acct === "a1" ? ["one/x"] : ["two/agent-repo"]),
    );
    store.defs = [
      def({ id: "c1", accountId: "a1", ...due }),
      def({ id: "c2", accountId: "a2", ...due }),
    ];
    expect((await scheduler.tick()).status).toBe("fired");
    const reposOf = (id: string) => store.fires.find((f) => f.id === id)?.repos;
    expect(reposOf("c1")).toEqual(["one/x"]);
    expect(reposOf("c2")).toEqual(["two/agent-repo"]);
  });

  it("an account with no unarchived repos claims its slot with no repos", async () => {
    const lookup = perAccount({
      a1: { configured: true, repos: [repo("one/x")] },
      a2: {
        configured: true,
        repos: [{ fullName: "two/old", archived: true }],
      },
    });
    const { store, scheduler } = setup("2026-11-14T07:00:05Z", lookup as never);
    store.defs = [
      def({ id: "c1", accountId: "a1", ...due }),
      def({ id: "c2", accountId: "a2", ...due }),
    ];
    expect((await scheduler.tick()).status).toBe("fired");
    expect(store.fires.map((f) => [f.id, f.repos])).toEqual([
      ["c1", ["one/x"]],
      ["c2", []],
    ]);
  });

  it("is skipped-* only when every due definition was skipped", async () => {
    const lookup = {
      async listRepositories() {
        return { configured: true, repos: [], syncState: "syncing" as const };
      },
    };
    const { store, scheduler } = setup("2026-11-14T07:00:05Z", lookup as never);
    store.defs = [
      def({ id: "c1", accountId: "a1", ...due }),
      def({ id: "c2", accountId: "a2", ...due }),
    ];
    expect((await scheduler.tick()).status).toBe("skipped-unconfigured");
    expect(store.fires).toEqual([]);
  });

  it("makes no lookup call for a definition with no account", async () => {
    const lookup = lister(REPOS);
    const { store, scheduler } = setup("2026-11-14T07:00:05Z", lookup);
    store.defs = [def({ ...due, accountId: null })];
    await scheduler.tick();
    expect(lookup.accounts).toEqual([]);
  });
});

describe("SystemCronScheduler — tolerant per-account lookup (GLC-3.3)", () => {
  type R = Awaited<ReturnType<LookupRepositoryLister["listRepositories"]>>;
  const repo = (fullName: string) => ({ fullName, archived: false });
  const due = { enabledAt: "2026-11-13T08:00:00.000Z" };
  const twoAccounts = (a1: R | Error) => ({
    async listRepositories(accountId?: string | null): Promise<R> {
      if (accountId === "a1") {
        if (a1 instanceof Error) throw a1;
        return a1;
      }
      return { configured: true, repos: [repo("beta/app")] };
    },
  });
  const run = async (a1: R | Error) => {
    const ctx = setup("2026-11-14T07:00:05Z", twoAccounts(a1) as never);
    ctx.store.defs = [
      def({ id: "d1", accountId: "a1", ...due }),
      def({ id: "d2", accountId: "a2", ...due }),
    ];
    const result = await ctx.scheduler.tick();
    return { ...ctx, result };
  };

  it("skips a never-synced account with a log line; other accounts still fire", async () => {
    const { store, logs, result } = await run({
      configured: true,
      repos: [],
      syncState: "syncing",
    });
    expect(result.status).toBe("fired");
    expect(store.fires.map((f) => f.id)).toEqual(["d2"]);
    expect(logs.some((l) => l.includes("has not synced yet"))).toBe(true);
  });

  it("uses a stale snapshot and logs its age", async () => {
    const { store, logs } = await run({
      configured: true,
      repos: [repo("acme/widgets")],
      syncState: "stale",
      fetchedAt: "2026-11-14T05:00:05Z",
    });
    expect(store.fires.map((f) => f.id).sort()).toEqual(["d1", "d2"]);
    expect(store.fires.find((f) => f.id === "d1")?.repos).toEqual([
      "acme/widgets",
    ]);
    expect(logs.some((l) => l.includes("stale lookup snapshot (2h old)"))).toBe(
      true,
    );
  });

  it("a rejecting lister skips only that account and never rejects the tick", async () => {
    const { store, logs, errors, result } = await run(new Error("boom"));
    expect(result.status).toBe("fired");
    expect(store.fires.map((f) => f.id)).toEqual(["d2"]);
    expect(logs.some((l) => l.includes("boom"))).toBe(true);
    expect(errors).toEqual([]);
  });
});

describe("SystemCronScheduler — loop-enabled agent coverage (SCPA-2.2)", () => {
  const due = { enabledAt: "2026-11-10T12:00:00.000Z", schedule: "0 7 * * *" };
  const NOW = "2026-11-14T07:00:05Z";

  it("an account with no covered repos claims the slot with no tasks; a later agent fires only later slots", async () => {
    let covered: string[] = [];
    const { store, clock, scheduler } = setup(
      NOW,
      lister(REPOS),
      async () => covered,
    );
    store.defs = [def(due)];
    const first = await scheduler.tick();
    expect(first.fired.map((f) => [f.claimed, f.taskCount])).toEqual([
      [true, 0],
    ]);
    expect(store.fires.map((f) => f.repos)).toEqual([[]]);
    covered = ["acme/widgets"];
    expect((await scheduler.tick()).fired).toEqual([]); // same slot: nothing due
    clock.current = new Date("2026-11-15T07:00:05Z");
    await scheduler.tick();
    expect(store.fires.map((f) => [f.scheduledFor, f.repos])).toEqual([
      ["2026-11-14T07:00:00.000Z", []],
      ["2026-11-15T07:00:00.000Z", ["acme/widgets"]],
    ]);
  });

  it("only covered repos fire; uncovered (loop-disabled-only) repos get no task", async () => {
    const { store, scheduler } = setup(NOW, lister(REPOS), async () => [
      "acme/gadgets",
    ]);
    store.defs = [def(due)];
    await scheduler.tick();
    expect(store.fires.map((f) => f.repos)).toEqual([["acme/gadgets"]]);
  });

  it("a selected cron intersects its repos with coverage", async () => {
    const { store, scheduler } = setup(NOW, lister(REPOS), async () => [
      "acme/gadgets",
    ]);
    store.defs = [
      def({
        ...due,
        repoScope: "selected",
        repos: ["acme/widgets", "acme/gadgets"],
      }),
    ];
    await scheduler.tick();
    expect(store.fires.map((f) => f.repos)).toEqual([["acme/gadgets"]]);
  });

  it("coverage is resolved per account, once per tick", async () => {
    const calls: string[] = [];
    const lookup = {
      async listRepositories(a?: string | null) {
        return {
          configured: true,
          repos: [
            { fullName: "shared/repo", archived: false },
            { fullName: `${a}/own`, archived: false },
          ],
        };
      },
    };
    const { store, scheduler } = setup(NOW, lookup as never, async (a) => {
      calls.push(a);
      return a === "a1" ? ["shared/repo", "a1/own"] : ["a2/own"];
    });
    store.defs = [
      def({ id: "c1", accountId: "a1", ...due }),
      def({ id: "c2", accountId: "a1", ...due }),
      def({ id: "c3", accountId: "a2", ...due }),
    ];
    await scheduler.tick();
    expect(calls).toEqual(["a1", "a2"]);
    expect(store.fires.map((f) => [f.accountId, f.repos])).toEqual([
      ["a1", ["shared/repo", "a1/own"]],
      ["a1", ["shared/repo", "a1/own"]],
      ["a2", ["a2/own"]],
    ]);
  });

  it("a coverage error for one account is logged with its id and does not stop others", async () => {
    const { store, scheduler, errors } = setup(
      NOW,
      lister(REPOS),
      async (a) => {
        if (a === "a1") throw new Error("db down");
        return ["acme/widgets"];
      },
    );
    store.defs = [
      def({ id: "c1", accountId: "a1", ...due }),
      def({ id: "c2", accountId: "a2", ...due }),
    ];
    const res = await scheduler.tick();
    expect(res.errors).toEqual([{ cronId: "c1", error: "db down" }]);
    expect(errors[0]).toContain("a1");
    expect(store.fires.map((f) => f.accountId)).toEqual(["a2"]);
  });

  it("a listing or fire failure for one account does not stop another's due crons", async () => {
    const lookup = {
      async listRepositories(a?: string | null) {
        if (a === "a1") throw new Error("listing 502");
        return {
          configured: true,
          repos: [{ fullName: "b/r", archived: false }],
        };
      },
    };
    const { store, scheduler } = setup(NOW, lookup as never, async () => [
      "b/r",
    ]);
    store.defs = [
      def({ id: "c1", accountId: "a1", ...due }),
      def({ id: "c2", accountId: "a2", ...due }),
      def({ id: "c3", accountId: "a3", ...due }),
    ];
    store.failFire = (c) => c.accountId === "a2";
    const res = await scheduler.tick();
    expect(res.errors.map((e) => e.cronId)).toEqual(["c2"]);
    expect(store.fires.map((f) => f.accountId)).toEqual(["a2", "a3"]);
  });
});

describe("SystemCronScheduler — no lookup App at all", () => {
  const due = { enabledAt: "2026-11-13T08:00:00.000Z" };
  function noLookup(covered: () => Promise<string[]>) {
    const store = new FakeStore();
    const logs: string[] = [];
    const scheduler = new SystemCronScheduler({
      store,
      coveredRepos: covered,
      clock: { now: () => new Date("2026-11-14T07:00:05Z") },
      log: (m) => logs.push(m),
      error: () => {},
    });
    return { store, scheduler, logs };
  }

  it("'all' fires on every covered repo, re-read each tick", async () => {
    let current = ["acme/widgets"];
    const { store, scheduler } = noLookup(async () => current);
    store.defs = [def({ repoScope: "all", ...due })];
    expect((await scheduler.tick()).status).toBe("fired");
    expect(store.fires[0]?.repos).toEqual(["acme/widgets"]);
    current = ["acme/widgets", "acme/gadgets"];
    store.defs = [def({ id: "second", repoScope: "all", ...due })];
    await scheduler.tick();
    expect(store.fires.find((f) => f.id === "second")?.repos).toEqual([
      "acme/widgets",
      "acme/gadgets",
    ]);
  });

  it("'selected' fires on the saved list narrowed to covered repos", async () => {
    const { store, scheduler } = noLookup(async () => [
      "acme/widgets",
      "acme/gadgets",
    ]);
    store.defs = [
      def({
        repoScope: "selected",
        repos: ["acme/widgets", "acme/uncovered"],
        ...due,
      }),
    ];
    await scheduler.tick();
    expect(store.fires[0]?.repos).toEqual(["acme/widgets"]);
  });

  it("no covered repos still claims the slot with no repos", async () => {
    const { store, scheduler } = noLookup(async () => []);
    store.defs = [def({ ...due })];
    expect((await scheduler.tick()).status).toBe("fired");
    expect(store.fires[0]?.repos).toEqual([]);
  });

  it("a coverage error is reported per definition and skips nothing else", async () => {
    const { store, scheduler } = noLookup(async () => {
      throw new Error("db down");
    });
    store.defs = [def({ ...due })];
    const result = await scheduler.tick();
    expect(result.errors[0]?.error).toBe("db down");
    expect(store.fires).toEqual([]);
  });
});
