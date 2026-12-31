import { describe, expect, test } from "bun:test";
import {
  buildProductionDeps,
  CRON_LABEL_COLOR,
  type CronLabelTaskRecord,
  type GhOpenPr,
  type PrCronLabelsDeps,
  runPrCronLabels,
  selectLabelsToRemove,
  selectPrsToLabel,
} from "./pr-cron-labels.ts";

const LONG_REF = "a".repeat(80);
const SYS = new Set(["nightly", "security-patrol", LONG_REF]);
const select = (prs: GhOpenPr[], tasks: CronLabelTaskRecord[]) =>
  selectPrsToLabel(prs, tasks, SYS);

const cronTask = (pr: number, ref = "nightly"): CronLabelTaskRecord => ({
  pr,
  originKind: "cron",
  originRef: ref,
});

const SW = {
  name: "shipwright",
  description: "Opened by a Shipwright agent",
  color: "4F8EF7",
};

describe("selectPrsToLabel", () => {
  test("labels a cron-originated PR", () => {
    expect(select([{ number: 1 }], [cronTask(1)])).toEqual([
      {
        prNumber: 1,
        labels: [
          SW,
          {
            name: "cron:nightly",
            description: "Opened by the Shipwright nightly cron job",
            color: CRON_LABEL_COLOR,
          },
        ],
      },
    ]);
  });

  test("non-cron task (skill, null, none) gets shipwright only", () => {
    const tasks = [
      { pr: 1, originKind: "skill", originRef: "x" },
      { pr: 2, originKind: null, originRef: null },
      { pr: 3 },
    ];
    expect(
      select([{ number: 1 }, { number: 2 }, { number: 3 }], tasks),
    ).toEqual([
      { prNumber: 1, labels: [SW] },
      { prNumber: 2, labels: [SW] },
      { prNumber: 3, labels: [SW] },
    ]);
  });

  test("cron task lacking only the cron label gets just that label", () => {
    const prs: GhOpenPr[] = [{ number: 1, labels: [{ name: "shipwright" }] }];
    const [t] = select(prs, [cronTask(1)]);
    expect(t?.labels.map((l) => l.name)).toEqual(["cron:nightly"]);
  });

  test("empty or missing originRef gets shipwright only", () => {
    expect(
      select(
        [{ number: 1 }, { number: 2 }, { number: 3 }],
        [
          { pr: 1, originKind: "cron", originRef: "" },
          { pr: 2, originKind: "cron", originRef: null },
          { pr: 3, originKind: "cron" },
        ],
      ),
    ).toEqual([
      { prNumber: 1, labels: [SW] },
      { prNumber: 2, labels: [SW] },
      { prNumber: 3, labels: [SW] },
    ]);
  });

  test("skips already-labelled PR", () => {
    const prs: GhOpenPr[] = [{ number: 1, labels: [{ name: "cron:nightly" }] }];
    expect(select(prs, [cronTask(1)])).toEqual([{ prNumber: 1, labels: [SW] }]);
  });

  test("skips PR already carrying every label", () => {
    const prs: GhOpenPr[] = [
      { number: 1, labels: [{ name: "cron:nightly" }, { name: "shipwright" }] },
    ];
    expect(select(prs, [cronTask(1)])).toEqual([]);
  });

  test("truncates label to 50 chars", () => {
    const ref = LONG_REF;
    const [t] = select([{ number: 1 }], [cronTask(1, ref)]);
    const cron = t?.labels[1];
    expect(cron?.name).toBe(`cron:${"a".repeat(45)}`);
    expect(cron?.name.length).toBe(50);
    expect(cron?.description).toContain(ref);
  });

  test("a truncated label already on the PR is skipped", () => {
    const ref = LONG_REF;
    const prs: GhOpenPr[] = [
      {
        number: 1,
        labels: [{ name: `cron:${"a".repeat(45)}` }, { name: "shipwright" }],
      },
    ];
    expect(select(prs, [cronTask(1, ref)])).toEqual([]);
  });

  test("skips PR with no linked task", () => {
    expect(select([{ number: 9 }], [cronTask(1)])).toEqual([]);
  });
});

const FIXED_NOW = new Date("2026-12-15T12:00:00.000Z");

function makeDeps(
  overrides: Partial<PrCronLabelsDeps> & {
    prs?: Record<string, GhOpenPr[]>;
    merged?: Record<string, GhOpenPr[]>;
    tasks?: Record<string, CronLabelTaskRecord[]>;
  } = {},
) {
  const calls: string[] = [];
  const ghArgs: string[][] = [];
  const deps: PrCronLabelsDeps = {
    getScopedRepos: () => ["o/a", "o/b"],
    now: () => FIXED_NOW,
    listSystemCronIds: async () => [...SYS],
    ghJson: (async (args: string[]) => {
      const repo = args[args.indexOf("--repo") + 1] as string;
      ghArgs.push(args);
      if (args[args.indexOf("--state") + 1] === "merged") {
        return overrides.merged?.[repo] ?? [];
      }
      calls.push(`gh:${repo}`);
      return overrides.prs?.[repo] ?? [];
    }) as PrCronLabelsDeps["ghJson"],
    listTasksWithPr: async (repo) => overrides.tasks?.[repo] ?? [],
    createLabel: async (repo, name) => {
      calls.push(`create:${repo}:${name}`);
    },
    addLabel: async (repo, pr, names) => {
      calls.push(`add:${repo}#${pr}:${names.join(",")}`);
    },
    removeLabel: async (repo, pr, names) => {
      calls.push(`remove:${repo}#${pr}:${names.join(",")}`);
    },
    ...overrides,
  };
  return { deps, calls, ghArgs };
}

describe("system-cron-only labels", () => {
  test("cron-origin task with a non-system ref gets shipwright only", () => {
    expect(
      select([{ number: 1 }], [cronTask(1, "cmx7b217p00p701reclrw9h0l")]),
    ).toEqual([{ prNumber: 1, labels: [SW] }]);
  });

  test("selectLabelsToRemove strips cuid labels from document/null-origin PRs", () => {
    const cuid = "cron:cmx7b217p00p701reclrw9h0l";
    const prs: GhOpenPr[] = [
      { number: 1, labels: [{ name: cuid }, { name: "shipwright" }] },
      { number: 2, labels: [{ name: cuid }] },
    ];
    const tasks = [
      { pr: 1, originKind: "document", originRef: "cmx7b217p00p701reclrw9h0l" },
      { pr: 2, originKind: null, originRef: null },
    ];
    expect(selectLabelsToRemove(prs, tasks, SYS)).toEqual([
      { prNumber: 1, names: [cuid] },
      { prNumber: 2, names: [cuid] },
    ]);
  });

  test("selectLabelsToRemove keeps a qualifying label, drops a mismatched one", () => {
    const prs: GhOpenPr[] = [
      { number: 1, labels: [{ name: "cron:security-patrol" }] },
      { number: 2, labels: [{ name: "cron:security-patrol" }] },
    ];
    expect(
      selectLabelsToRemove(
        prs,
        [cronTask(1, "security-patrol"), cronTask(2, "nightly")],
        SYS,
      ),
    ).toEqual([{ prNumber: 2, names: ["cron:security-patrol"] }]);
  });

  test("selectLabelsToRemove leaves unlinked PRs alone", () => {
    expect(
      selectLabelsToRemove(
        [{ number: 9, labels: [{ name: "cron:zzz" }] }],
        [],
        SYS,
      ),
    ).toEqual([]);
  });

  test("sweep removes a leaked label, and a removal failure does not abort", async () => {
    const { deps, calls } = makeDeps({
      getScopedRepos: () => ["o/a"],
      prs: {
        "o/a": [
          {
            number: 1,
            labels: [{ name: "cron:leak" }, { name: "shipwright" }],
          },
          {
            number: 2,
            labels: [{ name: "cron:leak" }, { name: "shipwright" }],
          },
        ],
      },
      tasks: { "o/a": [{ pr: 1 }, { pr: 2 }] },
      removeLabel: async (_r, pr, names) => {
        if (pr === 1) throw new Error("nope");
        calls.push(`remove:${pr}:${names.join(",")}`);
      },
    });
    await runPrCronLabels(deps);
    expect(calls).toContain("remove:2:cron:leak");
  });

  test("registry failure skips the sweep without touching labels", async () => {
    const { deps, calls } = makeDeps({
      listSystemCronIds: async () => {
        throw new Error("down");
      },
      prs: { "o/a": [{ number: 1, labels: [{ name: "cron:x" }] }] },
      tasks: { "o/a": [{ pr: 1 }] },
    });
    await runPrCronLabels(deps);
    expect(calls).toEqual([]);
  });
});

describe("runPrCronLabels", () => {
  test("creates each label once per repo then applies per PR", async () => {
    const { deps, calls } = makeDeps({
      getScopedRepos: () => ["o/a"],
      prs: { "o/a": [{ number: 5 }, { number: 6 }] },
      tasks: { "o/a": [cronTask(5), cronTask(6)] },
    });
    await runPrCronLabels(deps);
    expect(calls).toEqual([
      "gh:o/a",
      "create:o/a:shipwright",
      "create:o/a:cron:nightly",
      "add:o/a#5:shipwright,cron:nightly",
      "add:o/a#6:shipwright,cron:nightly",
    ]);
  });

  test("passes colours and descriptions to createLabel", async () => {
    const created: string[][] = [];
    const { deps } = makeDeps({
      getScopedRepos: () => ["o/a"],
      prs: { "o/a": [{ number: 5 }] },
      tasks: { "o/a": [cronTask(5)] },
      createLabel: async (_r, n, d, c) => {
        created.push([n, d, c]);
      },
    });
    await runPrCronLabels(deps);
    expect(created).toEqual([
      ["shipwright", "Opened by a Shipwright agent", "4F8EF7"],
      [
        "cron:nightly",
        "Opened by the Shipwright nightly cron job",
        CRON_LABEL_COLOR,
      ],
    ]);
  });

  test("unlinked PR is left untouched", async () => {
    const { deps, calls } = makeDeps({
      getScopedRepos: () => ["o/a"],
      prs: { "o/a": [{ number: 9 }] },
      tasks: { "o/a": [cronTask(5)] },
    });
    await runPrCronLabels(deps);
    expect(calls).toEqual(["gh:o/a"]);
  });

  test("creates label then applies it", async () => {
    const { deps, calls } = makeDeps({
      getScopedRepos: () => ["o/a"],
      prs: { "o/a": [{ number: 5 }] },
      tasks: { "o/a": [cronTask(5)] },
    });
    await runPrCronLabels(deps);
    expect(calls).toEqual([
      "gh:o/a",
      "create:o/a:shipwright",
      "create:o/a:cron:nightly",
      "add:o/a#5:shipwright,cron:nightly",
    ]);
  });

  test("makes no label calls when nothing needs labelling", async () => {
    const { deps, calls } = makeDeps({
      prs: {
        "o/a": [
          {
            number: 5,
            labels: [{ name: "cron:nightly" }, { name: "shipwright" }],
          },
        ],
      },
      tasks: { "o/a": [cronTask(5)] },
    });
    await runPrCronLabels(deps);
    expect(calls.filter((c) => !c.startsWith("gh:"))).toEqual([]);
  });

  test("isolates per-repo failures", async () => {
    const { deps, calls } = makeDeps({
      listTasksWithPr: async (repo) => {
        if (repo === "o/a") throw new Error("boom");
        return [cronTask(7)];
      },
      prs: { "o/b": [{ number: 7 }] },
    });
    await runPrCronLabels(deps);
    expect(calls).toContain("add:o/b#7:shipwright,cron:nightly");
  });

  test("isolates per-PR failures", async () => {
    const { deps, calls } = makeDeps({
      getScopedRepos: () => ["o/a"],
      prs: { "o/a": [{ number: 1 }, { number: 2 }] },
      tasks: { "o/a": [cronTask(1), cronTask(2)] },
      addLabel: async (_r, pr, names) => {
        if (pr === 1) throw new Error("nope");
        calls.push(`add:${pr}:${names.join(",")}`);
      },
    });
    await runPrCronLabels(deps);
    expect(calls).toContain("add:2:shipwright,cron:nightly");
  });

  test("a label that fails to upsert is skipped, others still apply", async () => {
    const { deps, calls } = makeDeps({
      getScopedRepos: () => ["o/a"],
      prs: { "o/a": [{ number: 1 }] },
      tasks: { "o/a": [cronTask(1)] },
      createLabel: async (_r, name) => {
        if (name === "shipwright") throw new Error("nope");
      },
      addLabel: async (_r, pr, names) => {
        calls.push(`add:${pr}:${names.join(",")}`);
      },
    });
    await runPrCronLabels(deps);
    expect(calls).toEqual(["gh:o/a", "add:1:cron:nightly"]);
  });

  test("labels a task-linked PR merged in the last 24h", async () => {
    const { deps, calls } = makeDeps({
      getScopedRepos: () => ["o/a"],
      merged: { "o/a": [{ number: 8 }] },
      tasks: { "o/a": [cronTask(8)] },
    });
    await runPrCronLabels(deps);
    expect(calls).toContain("add:o/a#8:shipwright,cron:nightly");
    expect(calls.filter((c) => c.startsWith("create:"))).toEqual([
      "create:o/a:shipwright",
      "create:o/a:cron:nightly",
    ]);
  });

  test("merged listing uses a 24h merged: search window", async () => {
    const { deps, ghArgs } = makeDeps({
      getScopedRepos: () => ["o/a"],
      tasks: { "o/a": [cronTask(8)] },
    });
    await runPrCronLabels(deps);
    const merged = ghArgs.find((a) => a.includes("merged"));
    expect(merged).toEqual([
      "pr",
      "list",
      "--state",
      "merged",
      "--search",
      "merged:>=2026-12-14T12:00:00.000Z",
      "--json",
      "number,labels",
      "--limit",
      "100",
      "--repo",
      "o/a",
    ]);
  });

  test("already-labelled merged PR is skipped", async () => {
    const { deps, calls } = makeDeps({
      getScopedRepos: () => ["o/a"],
      merged: {
        "o/a": [
          {
            number: 8,
            labels: [{ name: "cron:nightly" }, { name: "shipwright" }],
          },
        ],
      },
      tasks: { "o/a": [cronTask(8)] },
    });
    await runPrCronLabels(deps);
    expect(calls.filter((c) => !c.startsWith("gh:"))).toEqual([]);
  });

  test("merged PR with no linked task is skipped", async () => {
    const { deps, calls } = makeDeps({
      getScopedRepos: () => ["o/a"],
      merged: { "o/a": [{ number: 9 }] },
      tasks: { "o/a": [cronTask(5)] },
    });
    await runPrCronLabels(deps);
    expect(calls.filter((c) => !c.startsWith("gh:"))).toEqual([]);
  });

  test("a PR in both open and merged lists is labelled once", async () => {
    const { deps, calls } = makeDeps({
      getScopedRepos: () => ["o/a"],
      prs: { "o/a": [{ number: 5 }] },
      merged: { "o/a": [{ number: 5 }] },
      tasks: { "o/a": [cronTask(5)] },
    });
    await runPrCronLabels(deps);
    expect(calls.filter((c) => c.startsWith("add:"))).toEqual([
      "add:o/a#5:shipwright,cron:nightly",
    ]);
  });

  test("stale-label removal is open-only: merged PRs never reach removal", async () => {
    const { deps, calls } = makeDeps({
      getScopedRepos: () => ["o/a"],
      merged: {
        "o/a": [
          {
            number: 7,
            labels: [{ name: "cron:leak" }, { name: "shipwright" }],
          },
        ],
      },
      tasks: { "o/a": [{ pr: 7 }] },
    });
    await runPrCronLabels(deps);
    expect(calls.filter((c) => c.startsWith("remove:"))).toEqual([]);
  });

  test("merged-list failure is logged and the open sweep still runs", async () => {
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    try {
      const { deps, calls } = makeDeps({
        getScopedRepos: () => ["o/a"],
        prs: { "o/a": [{ number: 5 }] },
        tasks: { "o/a": [cronTask(5)] },
        ghJson: (async (args: string[]) => {
          if (args.includes("merged")) throw new Error("search down");
          return [{ number: 5 }];
        }) as PrCronLabelsDeps["ghJson"],
      });
      await runPrCronLabels(deps);
      expect(calls).toContain("add:o/a#5:shipwright,cron:nightly");
      expect(warnings).toEqual([
        [
          "[pr-cron-labels] failed to list merged PRs for %s:",
          "o/a",
          "search down",
        ],
      ]);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("never throws when getScopedRepos fails", async () => {
    const { deps } = makeDeps({
      getScopedRepos: () => {
        throw new Error("x");
      },
    });
    await expect(runPrCronLabels(deps)).resolves.toBeUndefined();
  });
});

describe("buildProductionDeps", () => {
  const json = (body: unknown) =>
    Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

  test("listTasksWithPr paginates and requests hasPr=true", async () => {
    const urls: string[] = [];
    const deps = buildProductionDeps({
      ghJson: async () => [] as never,
      ghRun: async () => {},
      getScopedRepos: () => [],
      fetchFn: (url) => {
        urls.push(String(url));
        return urls.length === 1
          ? json({ tasks: [{ pr: 1 }], nextCursor: "c1" })
          : json({ tasks: [{ pr: 2 }] });
      },
    });
    expect(await deps.listTasksWithPr("o/r")).toEqual([{ pr: 1 }, { pr: 2 }]);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("cursor=c1");
    expect(urls[0]).toContain("repo=o%2Fr");
    expect(urls[0]).toContain("hasPr=true");
  });

  test("listTasksWithPr throws on a non-2xx response", async () => {
    const deps = buildProductionDeps({
      ghJson: async () => [] as never,
      ghRun: async () => {},
      getScopedRepos: () => [],
      fetchFn: () => Promise.resolve(new Response("", { status: 500 })),
    });
    await expect(deps.listTasksWithPr("o/r")).rejects.toThrow("500");
  });

  test("createLabel and addLabel shell out via ghRun", async () => {
    const calls: string[][] = [];
    const deps = buildProductionDeps({
      ghJson: async () => [] as never,
      ghRun: async (args) => {
        calls.push(args);
      },
      getScopedRepos: () => [],
    });
    await deps.createLabel("o/r", "cron:x", "desc", "8B5CF6");
    await deps.addLabel("o/r", 7, ["shipwright", "cron:x"]);
    expect(calls[0]).toEqual([
      "label",
      "create",
      "cron:x",
      "--description",
      "desc",
      "--color",
      "8B5CF6",
      "--force",
      "--repo",
      "o/r",
    ]);
    expect(calls[1]).toEqual([
      "pr",
      "edit",
      "7",
      "--add-label",
      "shipwright,cron:x",
      "--repo",
      "o/r",
    ]);
  });

  test("removeLabel shells out via ghRun with --remove-label", async () => {
    const calls: string[][] = [];
    const deps = buildProductionDeps({
      ghJson: async () => [] as never,
      ghRun: async (args) => {
        calls.push(args);
      },
      getScopedRepos: () => [],
    });
    await deps.removeLabel("o/r", 7, ["cron:a", "cron:b"]);
    expect(calls[0]).toEqual([
      "pr",
      "edit",
      "7",
      "--remove-label",
      "cron:a,cron:b",
      "--repo",
      "o/r",
    ]);
  });

  test("listSystemCronIds reads ids from GET /system-crons", async () => {
    const deps = buildProductionDeps({
      ghJson: async () => [] as never,
      ghRun: async () => {},
      getScopedRepos: () => [],
      fetchFn: () => json({ systemCrons: [{ id: "a" }, { id: "b" }] }),
    });
    expect(await deps.listSystemCronIds()).toEqual(["a", "b"]);
  });

  test("listSystemCronIds throws on a non-2xx response", async () => {
    const deps = buildProductionDeps({
      ghJson: async () => [] as never,
      ghRun: async () => {},
      getScopedRepos: () => [],
      fetchFn: () => Promise.resolve(new Response("", { status: 403 })),
    });
    await expect(deps.listSystemCronIds()).rejects.toThrow("403");
  });
});
