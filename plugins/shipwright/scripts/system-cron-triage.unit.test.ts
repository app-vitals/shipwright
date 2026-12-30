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

  /** A store with no system crons of its own and one task. */
  async function cli(args: string[], task: TaskRow = leak) {
    const patched: unknown[] = [];
    let out = "";
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = new URL(String(input));
      if (init?.method === "PATCH") patched.push(JSON.parse(String(init.body)));
      if (url.pathname === "/system-crons") {
        return Response.json({ systemCrons: [] });
      }
      if (url.pathname === "/tasks") {
        return Response.json({ tasks: [task], nextCursor: null });
      }
      return Response.json(task);
    }) as typeof fetch;
    const code = await main([...args, "--json"], {
      env: {
        SHIPWRIGHT_TASK_STORE_URL: "http://store.test",
        SHIPWRIGHT_TASK_STORE_TOKEN: "t",
      },
      stdout: (text) => {
        out += text;
      },
      stderr: () => {},
      fetchFn,
    });
    return { code, body: out ? JSON.parse(out) : null, patched };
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

  it("lists a learn-dream review task", async () => {
    for (const args of [["list"], ["list", "--patrol", "learn-dream"]]) {
      const r = await cli(args, learning);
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
});
