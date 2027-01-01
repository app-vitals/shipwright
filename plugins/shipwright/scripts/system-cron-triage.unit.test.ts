/**
 * system-cron-triage.ts pure logic: selection, ordering, and the merge of a new
 * record with the entries already saved.
 */
import { describe, expect, it } from "bun:test";
import { DEFAULT_SYSTEM_CRONS } from "../../../task-store/src/system-cron-service.ts";
import {
  AGENT_PATROLS,
  BUILT_IN_PATROLS,
  countByPatrol,
  improvementId,
  MAX_IMPROVEMENTS,
  MAX_TEXT,
  main,
  mergeEntry,
  movedOn,
  parseImprovement,
  selectItems,
  type TaskRow,
  unplanned,
} from "./system-cron-triage.ts";

const patrols = new Set<string>(BUILT_IN_PATROLS);

function row(id: string, over: Partial<TaskRow> = {}): TaskRow {
  return {
    id,
    status: "blocked",
    title: id,
    repo: "org/r",
    originRef: "entropy-patrol",
    blockedReason: "needs-review: which one?",
    hitl: false,
    createdAt: "2026-01-02T00:00:00.000Z",
    blockedBy: [],
    ...over,
  };
}

const ids = (rows: TaskRow[], opts = {}) =>
  selectItems(rows, { patrols, ...opts }).map((i) => i.id);

describe("BUILT_IN_PATROLS", () => {
  it("matches the task store's built-in system crons", () => {
    expect<string[]>([...BUILT_IN_PATROLS].sort()).toEqual(
      DEFAULT_SYSTEM_CRONS.map((c) => c.id).sort(),
    );
  });
});

describe("selectItems", () => {
  it("includes review, plan and hitl waits, with the wait named", () => {
    const items = selectItems(
      [
        row("a"),
        row("b", { blockedReason: "needs-plan: too big" }),
        row("c", { status: "pending", hitl: true, blockedReason: null }),
      ],
      { patrols },
    );
    expect(items.map((i) => [i.id, i.waiting])).toEqual([
      ["a", "review"],
      ["b", "plan"],
      ["c", "hitl"],
    ]);
  });

  it("leaves out tasks that do not wait for a person", () => {
    expect(
      ids([
        row("pending", { status: "pending", blockedReason: null }),
        row("failed", { blockedReason: "tests failed" }),
        row("done", { status: "done", hitl: true }),
        row("leak", { originRef: "leak-scan", hitl: true }),
        row("none", { originRef: null }),
      ]),
    ).toEqual([]);
  });

  it("leaves out a hitl task that waits for another task", () => {
    const dep = { type: "dependency", id: "x", status: "pending" };
    expect(
      ids([
        row("dep-hitl", {
          status: "pending",
          hitl: true,
          blockedReason: null,
          blockedBy: [dep],
        }),
        // Asks a question of its own, so it waits for a person too.
        row("dep-review", { blockedBy: [dep] }),
      ]),
    ).toEqual(["dep-review"]);
  });

  it("leaves out started tasks", () => {
    expect(
      ids([
        row("claimed", { claimedBy: "agent-1" }),
        row("started", { startedAt: "2026-01-03T00:00:00Z" }),
        row("pr", { pr: 4 }),
        row("url", { prUrl: "https://example.com/pr/1" }),
      ]),
    ).toEqual([]);
  });

  it("leaves out held items unless asked, and marks other outcomes", () => {
    const rows = [
      row("held", { metadata: { systemCronTriage: { outcome: "held" } } }),
      row("seen", { metadata: { systemCronTriage: { outcome: "wrong" } } }),
    ];
    expect(ids(rows)).toEqual(["seen"]);
    expect(ids(rows, { includeHeld: true })).toEqual(["held", "seen"]);
    expect(selectItems(rows, { patrols })[0]?.outcome).toBe("wrong");
  });

  it("orders oldest first, ties by id", () => {
    expect(
      ids([
        row("z", { createdAt: "2026-01-03T00:00:00.000Z" }),
        row("b"),
        row("a"),
        row("old", { createdAt: "2026-01-01T00:00:00.000Z" }),
      ]),
    ).toEqual(["old", "a", "b", "z"]);
  });

  it("hides another person's items when it can tell whose they are", () => {
    const rows = [
      row("mine", { ownerType: "user" }),
      row("theirs", { ownerType: "user" }),
      row("agents", { ownerType: "agent" }),
      row("nobody"),
    ];
    const mineIds = new Set(["mine"]);
    expect(
      selectItems(rows, { patrols, mineIds }).map((i) => [i.id, i.owner]),
    ).toEqual([
      ["agents", "unowned"],
      ["mine", "mine"],
      ["nobody", "unowned"],
    ]);
    expect(
      selectItems(rows, { patrols, mineIds, includeOthers: true }).find(
        (i) => i.id === "theirs",
      )?.owner,
    ).toBe("other");
    // Without a requester nothing is hidden.
    expect(
      selectItems(rows, { patrols }).find((i) => i.id === "theirs")?.owner,
    ).toBe("owned");
  });

  it("counts per patrol", () => {
    const items = selectItems(
      [row("a"), row("b"), row("c", { originRef: "environments" })],
      { patrols },
    );
    expect(countByPatrol(items)).toEqual({
      "entropy-patrol": 2,
      environments: 1,
    });
  });
});

describe("selectItems — leaked keys", () => {
  const all = new Set<string>([...BUILT_IN_PATROLS, ...AGENT_PATROLS]);
  const day = (n: number) => `2026-01-0${n}T00:00:00.000Z`;
  const leak = (id: string, n: number, leakPatrol?: unknown) =>
    row(id, {
      originRef: "leak-patrol",
      status: "pending",
      hitl: true,
      blockedReason: null,
      createdAt: day(n),
      metadata: leakPatrol === undefined ? undefined : { leakPatrol },
    });
  const facts = (inUse: string, look = "random-looking") => ({
    programs: ["curl"],
    names: ["API_TOKEN"],
    destinations: ["public host"],
    length: 40,
    look,
    inUse,
  });
  const env = (inUse: string, look?: string) => ({
    envVar: "API_TOKEN",
    facts: facts(inUse, look),
  });
  const rule = (...keys: unknown[]) => ({
    rule: "some-rule",
    keyCount: keys.length,
    keys,
  });
  const key = (inUse: string, look?: string) => ({
    facts: facts(inUse, look),
  });
  const select = (rows: TaskRow[]) => selectItems(rows, { patrols: all });
  const order = (rows: TaskRow[]) => select(rows).map((i) => i.id);

  it("lists keys in use, then unknown real debt, then the rest by age", () => {
    const rows = [
      row("other", { createdAt: day(1) }),
      leak("unused", 2, env("no")),
      leak("unknown", 3, env("not known")),
      leak("used", 5, env("yes")),
      leak("unknown-old", 2, env("not known")),
      leak("used-old", 4, env("yes")),
    ];
    expect(order(rows)).toEqual([
      "used-old",
      "used",
      "unknown-old",
      "unknown",
      "other",
      "unused",
    ]);
  });

  it("gives the reason only for items listed early", () => {
    const items = select([
      leak("used", 1, env("yes")),
      leak("unknown", 2, env("not known")),
      leak("unused", 3, env("no")),
    ]);
    expect(items.map((i) => i.early)).toEqual([
      "the agent still uses a leaked key",
      "real debt, and not known whether the agent still uses the key",
      undefined,
    ]);
    expect(Object.hasOwn(items[2] ?? {}, "early")).toBe(false);
  });

  it("does not move an unknown item whose verdict is false alarm", () => {
    const rows = [
      row("other", { createdAt: day(1) }),
      leak("words-env", 2, env("not known", "plain words")),
      leak("words-rule", 3, rule(key("not known", "plain words"))),
    ];
    expect(order(rows)).toEqual(["other", "words-env", "words-rule"]);
  });

  it("moves plain words that the agent still uses", () => {
    expect(
      order([
        row("other", { createdAt: day(1) }),
        leak("words", 2, env("yes", "plain words")),
      ]),
    ).toEqual(["words", "other"]);
  });

  it("reads every key of a rule task", () => {
    const rows = [
      row("other", { createdAt: day(1) }),
      leak("unused", 2, rule(key("no"), key("no"))),
      leak("unknown", 3, rule(key("no"), key("not known"))),
      leak("used", 4, rule(key("not known"), key("yes"))),
      // Unlisted keys keep the verdict at real debt.
      leak("unlisted", 5, {
        ...rule(key("not known", "plain words")),
        keyCount: 30,
      }),
    ];
    expect(order(rows)).toEqual([
      "used",
      "unknown",
      "unlisted",
      "other",
      "unused",
    ]);
  });

  it("only moves items of the leak patrol", () => {
    const rows = [
      row("other", { createdAt: day(1) }),
      row("not-leak", {
        createdAt: day(2),
        metadata: { leakPatrol: env("yes") },
      }),
    ];
    expect(order(rows)).toEqual(["other", "not-leak"]);
  });

  it("keeps items with missing or malformed evidence in place by age", () => {
    const malformed: unknown[] = [
      undefined,
      null,
      "text",
      7,
      [],
      {},
      { facts: null },
      { facts: "yes" },
      { facts: [] },
      { facts: {} },
      { envVar: "A", facts: { inUse: "maybe" } },
      { envVar: "A", facts: { inUse: true } },
      { rule: "r" },
      { rule: "r", keys: null },
      { rule: "r", keys: "yes" },
      { rule: "r", keys: { facts: facts("yes") } },
      { rule: "r", keys: [null, 3, "x", {}, { facts: null }] },
      { rule: "r", keys: [{ facts: { inUse: "YES" } }], keyCount: "9" },
    ];
    const rows = [
      row("first", { createdAt: day(1) }),
      ...malformed.map((m, i) => leak(`m${String(i).padStart(2, "0")}`, 2, m)),
      row("bad-metadata", {
        originRef: "leak-patrol",
        createdAt: day(3),
        metadata: "nonsense",
      }),
    ];
    const items = select(rows);
    expect(items.map((i) => i.id)).toEqual(rows.map((r) => r.id));
    expect(items.filter((i) => i.early !== undefined)).toEqual([]);
  });
});

describe("mergeEntry", () => {
  const at1 = "2026-02-01T00:00:00.000Z";
  const at2 = "2026-02-02T00:00:00.000Z";
  const add = (area: string, text: string) =>
    parseImprovement(`${area}=${text}`);

  it("updates the outcome and keeps earlier improvements", () => {
    const first = mergeEntry(undefined, {
      outcome: "held",
      reason: "ask later",
      at: at1,
      improvements: [add("task-text", "say which file")],
    });
    const second = mergeEntry(first, {
      outcome: "fixed",
      reason: "done",
      at: at2,
      improvements: [
        add("routing", "should be auto"),
        add("task-text", "say which file"),
      ],
    });
    expect(second).toMatchObject({
      outcome: "fixed",
      reason: "done",
      at: at2,
    });
    expect(second.improvements?.map((i) => i.text)).toEqual([
      "say which file",
      "should be auto",
    ]);
    expect(second.improvements?.[0]?.at).toBe(at1);
  });

  it("keeps the planned mark of an earlier improvement", () => {
    const planned = { session: "s", spec: "1", at: at1 };
    const merged = mergeEntry(
      {
        improvements: [
          {
            id: improvementId("skill", "x"),
            area: "skill",
            text: "x",
            at: at1,
            planned,
          },
        ],
      },
      {
        outcome: "fixed",
        reason: "r",
        at: at2,
        improvements: [add("skill", "x")],
      },
    );
    expect(merged.improvements).toHaveLength(1);
    expect(merged.improvements?.[0]?.planned).toEqual(planned);
  });

  it("bounds the number of improvements", () => {
    const many = Array.from({ length: MAX_IMPROVEMENTS + 1 }, (_, i) =>
      add("skill", `n${i}`),
    );
    expect(() =>
      mergeEntry(undefined, { at: at1, improvements: many }),
    ).toThrow(`at most ${MAX_IMPROVEMENTS} improvements`);
  });

  it("counts the saved improvements towards the limit", () => {
    const full = mergeEntry(undefined, {
      at: at1,
      improvements: Array.from({ length: MAX_IMPROVEMENTS }, (_, i) =>
        add("skill", `n${i}`),
      ),
    });
    expect(() =>
      mergeEntry(full, { at: at2, improvements: [add("skill", "one more")] }),
    ).toThrow(`at most ${MAX_IMPROVEMENTS} improvements`);
  });

  it("refuses to overwrite a saved value that is not a list", () => {
    expect(() =>
      mergeEntry(
        { improvements: "oops" },
        { at: at1, improvements: [add("skill", "x")] },
      ),
    ).toThrow("not a list");
  });
});

describe("parseImprovement", () => {
  it("rejects an unknown area, empty text and long text", () => {
    expect(() => parseImprovement("colour=x")).toThrow("unknown area 'colour'");
    expect(() => parseImprovement("skill=  ")).toThrow("empty");
    expect(() => parseImprovement("no-separator")).toThrow("area=text");
    expect(() => parseImprovement(`skill=${"x".repeat(MAX_TEXT + 1)}`)).toThrow(
      `${MAX_TEXT}`,
    );
  });

  it("keeps '=' inside the text", () => {
    expect(parseImprovement("skill=a=b").text).toBe("a=b");
  });
});

describe("movedOn", () => {
  it("reports a changed status or a started waiting task", () => {
    expect(movedOn({ id: "t", status: "blocked" }, "blocked")).toBeNull();
    expect(movedOn({ id: "t", status: "done" }, "blocked")).toContain("done");
    expect(
      movedOn({ id: "t", status: "pending", claimedBy: "a" }, "pending"),
    ).toContain("started");
    // A finished task keeps its claim; recording it is fine.
    expect(
      movedOn({ id: "t", status: "done", claimedBy: "a" }, "done"),
    ).toBeNull();
  });
});

describe("unplanned", () => {
  it("lists only improvements neither planned nor dropped", () => {
    const base = { area: "skill", text: "t", at: "2026-01-01T00:00:00Z" };
    const rows = [
      row("a", {
        metadata: {
          systemCronTriage: {
            improvements: [
              { ...base, id: "open" },
              { ...base, id: "planned", planned: {} },
              { ...base, id: "dropped", dropped: {} },
            ],
          },
        },
      }),
      row("b"),
    ];
    expect(unplanned(rows).map((i) => i.ref)).toEqual(["a#open"]);
  });
});

describe("agent patrols", () => {
  const leak = row("leak-1", {
    originRef: "leak-patrol",
    repo: null,
    status: "pending",
    hitl: true,
    blockedReason: null,
  });

  const learning = row("learn-1", {
    originRef: "learn-dream",
    status: "blocked",
    blockedReason: "needs-review: which doc owns this?",
  });

  /**
   * One command against a store holding `tasks`. `crons` answers GET
   * /system-crons (default: no custom crons). Returns the exit code, the
   * parsed JSON output, stderr, every PATCH body and every request path.
   */
  async function cli(
    args: string[],
    {
      tasks = [leak],
      crons = () => Response.json({ systemCrons: [] }),
    }: { tasks?: TaskRow[]; crons?: () => Response } = {},
  ) {
    const patched: unknown[] = [];
    const paths: string[] = [];
    let out = "";
    let err = "";
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      if (init?.method === "PATCH") patched.push(JSON.parse(String(init.body)));
      if (url.pathname === "/system-crons") return crons();
      if (url.pathname === "/tasks") {
        // The store filters by origin; the fake does too.
        const origin = url.searchParams.get("originRef");
        const matching = tasks.filter((t) => !origin || t.originRef === origin);
        return Response.json({ tasks: matching, nextCursor: null });
      }
      const task = tasks.find((t) => `/tasks/${t.id}` === url.pathname);
      return task
        ? Response.json(task)
        : new Response("not found", { status: 404 });
    }) as typeof fetch;
    const code = await main([...args, "--json"], {
      env: {
        SHIPWRIGHT_TASK_STORE_URL: "http://store.test",
        SHIPWRIGHT_TASK_STORE_TOKEN: "t",
      },
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      fetchFn,
    });
    return {
      code,
      body: out ? JSON.parse(out) : null,
      err,
      patched,
      paths,
    };
  }

  it("is kept apart from the task store's built-in crons", () => {
    expect<string[]>([...AGENT_PATROLS]).toEqual([
      "leak-patrol",
      "learn-dream",
    ]);
    for (const patrol of AGENT_PATROLS) {
      expect<string[]>([...BUILT_IN_PATROLS]).not.toContain(patrol);
    }
  });

  it("lists a leak task, also when filtered to its patrol", async () => {
    for (const args of [["list"], ["list", "--patrol", "leak-patrol"]]) {
      const r = await cli(args);
      expect(r.code).toBe(0);
      expect(r.body.counts).toEqual({ "leak-patrol": 1 });
      expect(r.body.items[0]).toMatchObject({ id: "leak-1", waiting: "hitl" });
    }
  });

  it("says why a leak item is listed early, as JSON and as text", async () => {
    const used = {
      ...leak,
      metadata: { leakPatrol: { envVar: "A", facts: { inUse: "yes" } } },
    };
    const r = await cli(["list"], { tasks: [used] });
    expect(r.body.items[0].early).toBe("the agent still uses a leaked key");

    let out = "";
    await main(["list"], {
      env: {
        SHIPWRIGHT_TASK_STORE_URL: "http://store.test",
        SHIPWRIGHT_TASK_STORE_TOKEN: "t",
      },
      stdout: (text) => {
        out += text;
      },
      fetchFn: (async (input: string | URL | Request) =>
        String(input).includes("/system-crons")
          ? Response.json({ systemCrons: [] })
          : Response.json({
              tasks: [used],
              nextCursor: null,
            })) as typeof fetch,
    });
    expect(out).toContain("early: the agent still uses a leaked key");
  });

  it("lists a learn-dream review task", async () => {
    for (const args of [["list"], ["list", "--patrol", "learn-dream"]]) {
      const r = await cli(args, { tasks: [learning] });
      expect(r.code).toBe(0);
      expect(r.body.counts).toEqual({ "learn-dream": 1 });
      expect(r.body.items[0]).toMatchObject({
        id: "learn-1",
        waiting: "review",
      });
    }
  });

  it("accepts a miss by the leak patrol", async () => {
    const r = await cli([
      "missed",
      "leak-1",
      "--patrol",
      "leak-patrol",
      "--text",
      "a key was not reported",
    ]);
    expect(r.code).toBe(0);
    expect(r.patched).toHaveLength(1);
  });

  describe("when GET /system-crons cannot be read", () => {
    const custom = row("custom-1", { originRef: "my-custom-cron" });
    const notFound = () => new Response("not found", { status: 404 });
    const broken = () => new Response("boom", { status: 500 });
    const everything = [row("built-in-1"), leak, learning, custom];
    const reads = (paths: string[]) => paths.includes("/system-crons");

    it("list: a 404 exits 0 with built-in and agent items and a warning", async () => {
      const r = await cli(["list"], { tasks: everything, crons: notFound });
      expect(r.code).toBe(0);
      expect(r.body.incomplete).toBeNull();
      expect(r.body.warnings).toEqual([
        expect.stringContaining("custom crons were not checked"),
      ]);
      expect(r.body.items.map((i: { id: string }) => i.id).sort()).toEqual([
        "built-in-1",
        "leak-1",
        "learn-1",
      ]);
      expect(r.body.counts).toEqual({
        "entropy-patrol": 1,
        "leak-patrol": 1,
        "learn-dream": 1,
      });
    });

    it("list: a 500 still exits 1 and marks the list incomplete", async () => {
      const r = await cli(["list"], { tasks: everything, crons: broken });
      expect(r.code).toBe(1);
      expect(r.body.incomplete).toBe("GET /system-crons failed: HTTP 500");
    });

    it("list: a 404 from /tasks is not a missing custom-cron route", async () => {
      const fetchFn = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        return url.pathname === "/tasks"
          ? new Response("not found", { status: 404 })
          : Response.json({ systemCrons: [] });
      }) as typeof fetch;
      const r = await main(["list", "--json"], {
        env: {
          SHIPWRIGHT_TASK_STORE_URL: "http://store.test",
          SHIPWRIGHT_TASK_STORE_TOKEN: "t",
        },
        stdout: () => {},
        stderr: () => {},
        fetchFn,
      });
      expect(r).toBe(1);
    });

    it("list --patrol: a built-in or agent name is accepted after a 404", async () => {
      const r = await cli(["list", "--patrol", "leak-patrol"], {
        tasks: everything,
        crons: notFound,
      });
      expect(r.code).toBe(0);
      expect(r.body.counts).toEqual({ "leak-patrol": 1 });
    });

    it("list --patrol: an unknown name after a 404 is refused and says so", async () => {
      const r = await cli(["list", "--patrol", "my-custom-cron"], {
        tasks: everything,
        crons: notFound,
      });
      expect(r.code).toBe(2);
      expect(r.err).toContain("custom crons could not be checked");
      expect(r.err).toContain("entropy-patrol");
    });

    it("list --patrol: an unknown name when the route was read is refused without the note", async () => {
      const r = await cli(["list", "--patrol", "nope"], { tasks: everything });
      expect(r.code).toBe(2);
      expect(r.err).toContain("unknown patrol 'nope'");
      expect(r.err).not.toContain("could not be checked");
    });

    it("missed: a built-in or agent name needs no read of the route", async () => {
      for (const patrol of ["security-patrol", "leak-patrol"]) {
        const r = await cli(
          ["missed", "built-in-1", "--patrol", patrol, "--text", "a miss"],
          { tasks: everything, crons: notFound },
        );
        expect(r.code).toBe(0);
        expect(reads(r.paths)).toBe(false);
        expect(r.patched).toHaveLength(1);
      }
    });

    it("missed: an unknown name after a 404 is refused and says so", async () => {
      const r = await cli(
        ["missed", "built-in-1", "--patrol", "my-custom-cron", "--text", "x"],
        { tasks: everything, crons: notFound },
      );
      expect(r.code).toBe(2);
      expect(r.err).toContain("custom crons could not be checked");
      expect(r.patched).toHaveLength(0);
    });

    it("missed: a custom name the route lists is accepted", async () => {
      const r = await cli(
        ["missed", "built-in-1", "--patrol", "my-custom-cron", "--text", "x"],
        {
          tasks: everything,
          crons: () =>
            Response.json({ systemCrons: [{ id: "my-custom-cron" }] }),
        },
      );
      expect(r.code).toBe(0);
      expect(r.patched).toHaveLength(1);
    });

    it("missed: a custom name after a 500 is an error, not a refusal", async () => {
      const r = await cli(
        ["missed", "built-in-1", "--patrol", "my-custom-cron", "--text", "x"],
        { tasks: everything, crons: broken },
      );
      expect(r.code).toBe(1);
      expect(r.err).toContain("HTTP 500");
      expect(r.err).toContain("custom crons could not be checked");
      expect(r.patched).toHaveLength(0);
    });

    it("improvements: works with the route unreachable and reads it never", async () => {
      const r = await cli(["improvements"], {
        tasks: [
          row("built-in-1", {
            metadata: {
              systemCronTriage: {
                improvements: [
                  {
                    id: "x1",
                    area: "skill",
                    text: "t",
                    at: "2026-01-01T00:00:00Z",
                  },
                ],
              },
            },
          }),
        ],
        crons: broken,
      });
      expect(r.code).toBe(0);
      expect(r.body.items).toHaveLength(1);
      expect(reads(r.paths)).toBe(false);
    });
  });
});
