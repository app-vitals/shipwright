import { describe, expect, it } from "bun:test";
import {
  applyTaskCap,
  type CandidateTask,
  countOpenCronTasks,
  main,
  selectPatrolTasks,
  type StoreTask,
} from "./patrol-task-cap.ts";

const REPO = "acme/widgets";
const TOKEN = "made-up-token-value";

/** The fields references/patrol-task-standard.md asks of every task. */
const STANDARD = {
  acceptanceCriteria: ["the check passes", "Test decision: none change"],
  complexity: 2,
  model: "haiku",
};

const task = (
  id: string,
  extra: Partial<CandidateTask> = {},
): CandidateTask => ({ id, source: "entropy-fix", ...STANDARD, ...extra });

const sec = (id: string, capSeverity: string) =>
  task(id, { source: "security-fix", capSeverity });

const select = (
  candidates: CandidateTask[],
  opts: { cap?: number | null; open?: number; existing?: string[] } = {},
) =>
  selectPatrolTasks(candidates, {
    cap: opts.cap === undefined ? 3 : opts.cap,
    openCount: opts.open ?? 0,
    existingIds: new Set(opts.existing ?? []),
  });

const ids = (r: { file: CandidateTask[] }) => r.file.map((t) => t.id);
const heldIds = (r: { held: { id: string }[] }) => r.held.map((h) => h.id);

describe("selectPatrolTasks — free slots", () => {
  const four = ["a", "b", "c", "d"].map((i) => task(i));

  it("files everything under the cap", () => {
    const r = select([task("a"), task("b")], { open: 1 });
    expect(ids(r)).toEqual(["a", "b"]);
    expect(r.held).toEqual([]);
  });

  it("files nothing at the cap", () => {
    const r = select(four, { open: 3 });
    expect(ids(r)).toEqual([]);
    expect(heldIds(r)).toEqual(["a", "b", "c", "d"]);
    expect(r.held.every((h) => h.reason === "cap")).toBe(true);
    expect(r.free).toBe(0);
  });

  it("files only the free slots when there are more candidates", () => {
    const r = select(four, { open: 1 });
    expect(ids(r)).toEqual(["a", "b"]);
    expect(heldIds(r)).toEqual(["c", "d"]);
  });

  it("files nothing when already over the cap", () => {
    const r = select(four, { open: 7 });
    expect(ids(r)).toEqual([]);
    expect(r.free).toBe(0);
  });

  it("does not let an already filed task take a free slot", () => {
    const r = select(four, { open: 2, existing: ["a", "b"] });
    expect(ids(r)).toEqual(["c"]);
    expect(r.existing).toEqual(["a", "b"]);
    expect(heldIds(r)).toEqual(["d"]);
  });

  it("strips the selection-only keys from filed tasks", () => {
    const r = select([task("a", { capSeverity: "high", capGroup: "g" })]);
    expect(r.file).toEqual([task("a")]);
  });
});

describe("selectPatrolTasks — severity order", () => {
  const mixed = [
    task("low", { capSeverity: "low" }),
    task("none"),
    task("medium", { capSeverity: "medium" }),
    task("critical", { capSeverity: "Critical" }),
    task("high", { capSeverity: "high" }),
  ];

  it("files the most severe first", () => {
    const r = select(mixed, { cap: 2 });
    expect(ids(r)).toEqual(["critical", "high"]);
    expect(heldIds(r).sort()).toEqual(["low", "medium", "none"]);
  });

  it("ranks a task with no severity last", () => {
    expect(ids(select(mixed, { cap: 4 }))).toEqual([
      "critical",
      "high",
      "medium",
      "low",
    ]);
  });

  it("keeps the input order between equal severities", () => {
    expect(ids(select([task("z"), task("a"), task("m")], { cap: 2 }))).toEqual([
      "z",
      "a",
    ]);
  });
});

describe("selectPatrolTasks — urgent exemption", () => {
  it("files critical and high security findings at the cap", () => {
    const r = select(
      [sec("m", "medium"), sec("h", "high"), sec("c", "critical")],
      { open: 3 },
    );
    expect(ids(r)).toEqual(["c", "h"]);
    expect(heldIds(r)).toEqual(["m"]);
  });

  it("files every urgent finding even past the cap, using the free slots first", () => {
    const r = select(
      [sec("m", "medium"), sec("c1", "critical"), sec("h1", "high")],
      { cap: 1 },
    );
    expect(ids(r)).toEqual(["c1", "h1"]);
    expect(heldIds(r)).toEqual(["m"]);
    expect(r.free).toBe(0);
  });

  it("files urgent findings when the cap could not be read", () => {
    const r = select([sec("h", "high"), sec("m", "medium")], { cap: null });
    expect(ids(r)).toEqual(["h"]);
    expect(heldIds(r)).toEqual(["m"]);
  });

  it("gives no exemption to a high finding of another patrol", () => {
    const r = select([task("h", { capSeverity: "high" })], { open: 3 });
    expect(ids(r)).toEqual([]);
  });
});

describe("selectPatrolTasks — dependency order", () => {
  const chain = [
    task("a"),
    task("b", { dependencies: ["a"] }),
    task("c", { dependencies: ["b"] }),
  ];

  it("files a chain prefix and holds the rest", () => {
    const r = select(chain, { cap: 2 });
    expect(ids(r)).toEqual(["a", "b"]);
    expect(heldIds(r)).toEqual(["c"]);
  });

  it("files the remainder once the earlier tasks exist", () => {
    const r = select(chain, { cap: 3, open: 2, existing: ["a", "b"] });
    expect(ids(r)).toEqual(["c"]);
  });

  it("files a dependency before its dependent even when listed after it", () => {
    const r = select([task("b", { dependencies: ["a"] }), task("a")], {
      cap: 1,
    });
    expect(ids(r)).toEqual(["a"]);
    expect(heldIds(r)).toEqual(["b"]);
  });

  it("never files a task whose dependency is not filed, severity aside", () => {
    const r = select(
      [
        task("dependent", { capSeverity: "critical", dependencies: ["base"] }),
        task("other", { capSeverity: "medium" }),
        task("base", { capSeverity: "low" }),
      ],
      { cap: 1 },
    );
    expect(ids(r)).toEqual(["other"]);
    expect(heldIds(r).sort()).toEqual(["base", "dependent"]);
  });

  it("holds a task whose dependency nothing files, without blocking others", () => {
    const r = select([task("x", { dependencies: ["gone"] }), task("y")]);
    expect(ids(r)).toEqual(["y"]);
    expect(r.held).toEqual([{ id: "x", reason: "dependency" }]);
  });

  it("reads the task id out of a flagged dependency edge", () => {
    const r = select([task("x", { dependencies: ["a@released"] })], {
      existing: ["a"],
    });
    expect(ids(r)).toEqual(["x"]);
  });
});

describe("selectPatrolTasks — groups", () => {
  const pair = [
    task("obs", { capGroup: "issue-1" }),
    task("fix", { capGroup: "issue-1", dependencies: ["obs"] }),
  ];

  it("holds both of a pair rather than filing one, and nothing jumps ahead", () => {
    const r = select([...pair, task("later")], { open: 2 });
    expect(ids(r)).toEqual([]);
    expect(heldIds(r)).toEqual(["obs", "fix", "later"]);
  });

  it("files both of a pair when both fit", () => {
    expect(ids(select(pair, { open: 1 }))).toEqual(["obs", "fix"]);
  });

  it("splits a group bigger than the whole cap so it cannot starve", () => {
    const r = select(pair, { cap: 1 });
    expect(ids(r)).toEqual(["obs"]);
    expect(heldIds(r)).toEqual(["fix"]);
  });
});

describe("selectPatrolTasks — the task standard", () => {
  const missingOf = (extra: Partial<CandidateTask>) =>
    select([task("a", extra)]).incomplete;

  it.each<[string, unknown]>([
    ["absent", undefined],
    ["empty", []],
    ["a string", "the check passes"],
    ["holding a blank bullet", ["ok", "  "]],
    ["holding a non-string", ["ok", 3]],
  ])("does not select a task whose acceptanceCriteria are %s", (_n, value) => {
    const r = select([task("a", { acceptanceCriteria: value })]);
    expect(ids(r)).toEqual([]);
    expect(r.incomplete).toEqual([
      { id: "a", missing: ["acceptanceCriteria"] },
    ]);
  });

  it.each([undefined, 0, 6, 2.5, "3"])("reports complexity %p", (value) => {
    expect(missingOf({ complexity: value })).toEqual([
      { id: "a", missing: ["complexity"] },
    ]);
  });

  it.each([undefined, "", "gpt", "Haiku"])("reports model %p", (value) => {
    expect(missingOf({ model: value })).toEqual([
      { id: "a", missing: ["model"] },
    ]);
  });

  it.each([1, 5])("accepts complexity %p", (complexity) => {
    expect(missingOf({ complexity })).toEqual([]);
  });

  it.each(["haiku", "sonnet", "opus"])("accepts model %s", (model) => {
    expect(missingOf({ model })).toEqual([]);
  });

  const why = "Recommendation: do it because it is safe.";

  it("wants a blocked task's recommendation in blockedReason", () => {
    const blocked = { status: "blocked", description: why };
    expect(
      missingOf({ ...blocked, blockedReason: "needs-review: which one?" }),
    ).toEqual([{ id: "a", missing: ["blockedReason Recommendation:"] }]);
    expect(
      missingOf({ status: "blocked", blockedReason: `needs-review: ? ${why}` }),
    ).toEqual([]);
  });

  it("wants any other person-bound task's recommendation in description", () => {
    expect(missingOf({ hitl: true, description: "Rotate it." })).toEqual([
      { id: "a", missing: ["description Recommendation:"] },
    ]);
    expect(missingOf({ hitl: true, description: "Recommendation: " })).toEqual([
      { id: "a", missing: ["description Recommendation:"] },
    ]);
    expect(missingOf({ hitl: true, description: `Text.\n${why}` })).toEqual([]);
  });

  it("asks no recommendation of a task an agent runs", () => {
    expect(missingOf({ status: "pending", hitl: false })).toEqual([]);
  });

  it("lists everything a task is missing", () => {
    const r = select([{ id: "bare", source: "entropy-fix", hitl: true }]);
    expect(r.incomplete).toEqual([
      {
        id: "bare",
        missing: [
          "acceptanceCriteria",
          "complexity",
          "model",
          "description Recommendation:",
        ],
      },
    ]);
  });

  it("files the complete tasks of a mixed batch, without using a slot", () => {
    const r = select(
      [
        task("bad", { capSeverity: "high", model: undefined }),
        task("b", { capSeverity: "medium" }),
        task("c", { capSeverity: "low" }),
      ],
      { cap: 2 },
    );
    expect(ids(r)).toEqual(["b", "c"]);
    expect(r.incomplete.map((i) => i.id)).toEqual(["bad"]);
    expect(r.held).toEqual([]);
    expect(r.free).toBe(0);
  });

  it("holds a dependent of an incomplete task, and no unrelated one", () => {
    const r = select([
      task("base", { complexity: undefined }),
      task("next", { dependencies: ["base"] }),
      task("other"),
    ]);
    expect(ids(r)).toEqual(["other"]);
    expect(r.held).toEqual([{ id: "next", reason: "dependency" }]);
  });

  it.each([3, 1])(
    "holds a whole group with one incomplete member, at cap %i",
    (cap) => {
      const r = select(
        [
          task("obs", { capGroup: "g" }),
          task("fix", { capGroup: "g", model: undefined }),
          task("other"),
        ],
        { cap },
      );
      expect(ids(r)).toEqual(["other"]);
      expect(r.held).toEqual([{ id: "obs", reason: "group" }]);
      expect(r.incomplete.map((i) => i.id)).toEqual(["fix"]);
    },
  );

  it("does not check a candidate already in the store", () => {
    const r = select([{ id: "old", source: "entropy-fix" }], {
      existing: ["old"],
    });
    expect(r.existing).toEqual(["old"]);
    expect(r.incomplete).toEqual([]);
  });

  it("does not exempt a critical security finding from the check", () => {
    const r = select(
      [{ ...sec("c", "critical"), acceptanceCriteria: [] }, sec("h", "high")],
      { open: 3 },
    );
    expect(ids(r)).toEqual(["h"]);
    expect(r.incomplete.map((i) => i.id)).toEqual(["c"]);
  });

  it("applies the check when the cap could not be read", () => {
    const r = select([{ ...sec("h", "high"), model: undefined }], {
      cap: null,
    });
    expect(ids(r)).toEqual([]);
    expect(r.incomplete.map((i) => i.id)).toEqual(["h"]);
  });

  it("does not check test-fix rows, which are not findings", () => {
    const r = select([{ id: "T-001", source: "test-fix" }]);
    expect(ids(r)).toEqual(["T-001"]);
    expect(r.incomplete).toEqual([]);
  });
});

describe("countOpenCronTasks", () => {
  const row = (id: string, o: Partial<StoreTask> = {}): StoreTask => ({
    id,
    status: "pending",
    source: "entropy-fix",
    originKind: "cron",
    originRef: "entropy-patrol",
    ...o,
  });

  it("counts every unfinished status, including ones waiting on a person", () => {
    const rows = [
      "pending",
      "in_progress",
      "pr_open",
      "approved",
      "blocked",
    ].map((status) => row(status, { status }));
    expect(countOpenCronTasks(rows, "entropy-patrol")).toBe(5);
  });

  it("ignores finished tasks, scan tasks, other crons and other origins", () => {
    const rows = [
      ...["merged", "done", "deployed", "released", "cancelled"].map((status) =>
        row(status, { status }),
      ),
      row("SC-entropy-patrol-x", { source: "system-cron" }),
      row("other-cron", { originRef: "security-patrol" }),
      row("manual", { originKind: "skill" }),
    ];
    expect(countOpenCronTasks(rows, "entropy-patrol")).toBe(0);
  });
});

// ─── Store reads ──────────────────────────────────────────────────────────────

interface FakeStore {
  crons?: unknown[];
  pages?: StoreTask[][];
  cronStatus?: number;
  taskStatus?: number;
  scopeDegraded?: boolean;
  throwOn?: string;
}

function fakeStore(opts: FakeStore = {}) {
  const urls: URL[] = [];
  const auth: (string | undefined)[] = [];
  const pages = opts.pages ?? [[]];
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    urls.push(url);
    auth.push((init?.headers as Record<string, string>)?.Authorization);
    if (opts.throwOn === url.pathname) {
      throw new Error(`connect failed with header Bearer ${TOKEN}`);
    }
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status });
    if (url.pathname === "/system-crons") {
      return json(opts.cronStatus ?? 200, {
        systemCrons: opts.crons ?? [
          { id: "entropy-patrol", maxOpenTasks: 2 },
          { id: "security-patrol", maxOpenTasks: 1 },
        ],
      });
    }
    const i = Number(url.searchParams.get("cursor") ?? 0);
    return json(opts.taskStatus ?? 200, {
      tasks: pages[i],
      nextCursor: i + 1 < pages.length ? String(i + 1) : null,
      scopeDegraded: opts.scopeDegraded ?? false,
    });
  }) as unknown as typeof fetch;
  return { urls, auth, fetchFn };
}

const openTask = (id: string): StoreTask => ({
  id,
  status: "blocked",
  source: "entropy-fix",
  originKind: "cron",
  originRef: "entropy-patrol",
});

const apply = (
  store: ReturnType<typeof fakeStore>,
  candidates: CandidateTask[],
  extra: { cronId?: string; accountId?: string } = {},
) =>
  applyTaskCap(
    {
      cronId: extra.cronId ?? "entropy-patrol",
      repo: REPO,
      candidates,
    },
    {
      fetchFn: store.fetchFn,
      baseUrl: "http://store.test",
      token: TOKEN,
      accountId: extra.accountId,
    },
  );

describe("applyTaskCap", () => {
  const two = [task("a"), task("b")];

  it("applies the cron's cap to the open tasks of every page", async () => {
    const store = fakeStore({
      pages: [[openTask("x")], [{ ...openTask("old"), status: "done" }]],
    });
    const r = await apply(store, [...two, task("old")]);
    expect(r).toMatchObject({
      cap: 2,
      capSource: "cron",
      open: 1,
      heldCount: 1,
      existing: ["old"],
    });
    expect(ids(r)).toEqual(["a"]);
    expect(r.error).toBeUndefined();
    expect(r.summary).toContain("held back 1");
  });

  it("reads the cap and every task of the repo, with the bearer token", async () => {
    const store = fakeStore();
    await apply(store, two);
    expect(store.urls.map((u) => u.pathname).sort()).toEqual([
      "/system-crons",
      "/tasks",
    ]);
    const tasks = store.urls.find((u) => u.pathname === "/tasks") as URL;
    expect(tasks.searchParams.get("repo")).toBe(REPO);
    expect(tasks.searchParams.get("limit")).toBe("1000");
    expect(tasks.searchParams.get("fields")).toBe(
      "status,source,originKind,originRef",
    );
    expect(tasks.searchParams.has("status")).toBe(false);
    expect(store.urls.every((u) => !u.searchParams.has("accountId"))).toBe(
      true,
    );
    expect(store.auth).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
  });

  it("names the account on both reads for an admin token", async () => {
    const store = fakeStore();
    await apply(store, two, { accountId: "acct-1" });
    expect(store.urls.map((u) => u.searchParams.get("accountId"))).toEqual([
      "acct-1",
      "acct-1",
    ]);
  });

  it.each([
    ["the account lists no such cron", []],
    ["the store predates the setting", [{ id: "entropy-patrol" }]],
  ])("uses the default cap of 3 when %s", async (_name, crons) => {
    const r = await apply(fakeStore({ crons }), [...two, task("c"), task("d")]);
    expect(r).toMatchObject({ cap: 3, capSource: "default", heldCount: 1 });
    expect(r.summary).toContain("default");
  });

  it.each<[string, FakeStore]>([
    ["the cron read fails", { cronStatus: 500 }],
    ["the task read fails", { taskStatus: 500 }],
    ["the agent's scope is degraded", { scopeDegraded: true }],
    [
      "the cap is not a positive integer",
      { crons: [{ id: "security-patrol", maxOpenTasks: 0 }] },
    ],
    [
      "several accounts hold the cron",
      {
        crons: [
          { id: "security-patrol", maxOpenTasks: 5 },
          { id: "security-patrol", maxOpenTasks: 9 },
        ],
      },
    ],
    ["the request throws", { throwOn: "/system-crons" }],
  ])("files only urgent findings when %s", async (_name, opts) => {
    const r = await apply(
      fakeStore(opts),
      [sec("h", "high"), sec("m", "medium")],
      { cronId: "security-patrol" },
    );
    expect(ids(r)).toEqual(["h"]);
    expect(r.heldCount).toBe(1);
    expect(r.cap).toBeNull();
    expect(r.error).toBeDefined();
    expect(r.summary).toContain("could not be read");
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it("names what each unfiled task is missing, and no task text", async () => {
    const secret = "text-from-the-task";
    const r = await apply(fakeStore(), [
      task("bad", {
        title: secret,
        description: secret,
        acceptanceCriteria: [secret, ""],
        model: secret,
      }),
      task("mate", { capGroup: "g" }),
      task("worse", { capGroup: "g", complexity: 9 }),
      task("ok"),
    ]);
    expect(r.summary).toContain(
      "not filed, missing fields: bad (acceptanceCriteria, model); worse (complexity)",
    );
    expect(r.summary).toContain("not filed, grouped with those: mate");
    expect(r.heldCount).toBe(0);
    const { file, ...report } = r;
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(ids(r)).toEqual(["ok"]);
  });

  it("states the HTTP status in the error", async () => {
    const r = await apply(fakeStore({ cronStatus: 403 }), two);
    expect(r.error).toBe("GET /system-crons failed: HTTP 403");
  });
});

// ─── CLI ──────────────────────────────────────────────────────────────────────

function cli(
  argv: string[],
  input: unknown = [task("a"), task("b"), task("c")],
  env: Record<string, string> = {},
  store = fakeStore(),
) {
  const written: Record<string, string> = {};
  const out: string[] = [];
  const err: string[] = [];
  return main(argv, {
    env: {
      SHIPWRIGHT_TASK_STORE_URL: "http://store.test/",
      SHIPWRIGHT_TASK_STORE_TOKEN: TOKEN,
      SHIPWRIGHT_AGENT_ID: "agent-1",
      ...env,
    },
    fetchFn: store.fetchFn,
    readFile: () => JSON.stringify(input),
    writeFile: (path, text) => {
      written[path] = text;
    },
    out: (m) => out.push(m),
    err: (m) => err.push(m),
  }).then((code) => ({ code, written, out, err, store }));
}

const ARGS = [
  "--cron",
  "entropy-patrol",
  "--repo",
  REPO,
  "--tasks",
  "in.json",
  "--out",
  "selected.json",
];

describe("CLI", () => {
  it("writes the selected tasks to --out and prints the report", async () => {
    const r = await cli(ARGS);
    expect(r.code).toBe(0);
    expect(
      JSON.parse(r.written["selected.json"]).map((t: StoreTask) => t.id),
    ).toEqual(["a", "b"]);
    const report = JSON.parse(r.out.join("\n"));
    expect(report.filed).toEqual(["a", "b"]);
    expect(report.held).toEqual([{ id: "c", reason: "cap" }]);
    expect(report.heldCount).toBe(1);
    expect(report.incomplete).toEqual([]);
    expect(report.file).toBeUndefined();
    expect(r.out.join("\n")).not.toContain(TOKEN);
  });

  it("reports an incomplete task and leaves it out of --out", async () => {
    const r = await cli(ARGS, [task("a", { model: undefined }), task("b")]);
    expect(r.code).toBe(0);
    const report = JSON.parse(r.out.join("\n"));
    expect(report.filed).toEqual(["b"]);
    expect(report.incomplete).toEqual([{ id: "a", missing: ["model"] }]);
    expect(
      JSON.parse(r.written["selected.json"]).map((t: StoreTask) => t.id),
    ).toEqual(["b"]);
  });

  it("sends SHIPWRIGHT_ACCOUNT_ID for an admin token only", async () => {
    const admin = await cli(ARGS, [], {
      SHIPWRIGHT_AGENT_ID: "",
      SHIPWRIGHT_ACCOUNT_ID: "acct-1",
    });
    expect(admin.store.urls[0].searchParams.get("accountId")).toBe("acct-1");
    const agent = await cli(ARGS, [], { SHIPWRIGHT_ACCOUNT_ID: "acct-1" });
    expect(agent.store.urls[0].searchParams.has("accountId")).toBe(false);
  });

  it.each<[string, string[], unknown, Record<string, string>]>([
    ["a missing flag", ARGS.slice(0, 6), [], {}],
    ["a malformed repo", ARGS.map((a) => (a === REPO ? "widgets" : a)), [], {}],
    ["input that is not an array", ARGS, { tasks: [] }, {}],
    ["a task with no id", ARGS, [{ title: "x" }], {}],
    ["a repeated id", ARGS, [task("a"), task("a")], {}],
    ["no store URL", ARGS, [], { SHIPWRIGHT_TASK_STORE_URL: "" }],
  ])("exits 2 and writes nothing on %s", async (_n, argv, input, env) => {
    const r = await cli(argv, input, env);
    expect(r.code).toBe(2);
    expect(r.written).toEqual({});
    expect(r.err.join("\n")).not.toContain(TOKEN);
  });
});
