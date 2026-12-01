import { describe, expect, test } from "bun:test";
import {
  buildProductionDeps,
  CRON_LABEL_COLOR,
  type CronLabelTaskRecord,
  type GhOpenPr,
  type PrCronLabelsDeps,
  runPrCronLabels,
  selectPrsToLabel,
} from "./pr-cron-labels.ts";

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
    expect(selectPrsToLabel([{ number: 1 }], [cronTask(1)])).toEqual([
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
      selectPrsToLabel([{ number: 1 }, { number: 2 }, { number: 3 }], tasks),
    ).toEqual([
      { prNumber: 1, labels: [SW] },
      { prNumber: 2, labels: [SW] },
      { prNumber: 3, labels: [SW] },
    ]);
  });

  test("cron task lacking only the cron label gets just that label", () => {
    const prs: GhOpenPr[] = [{ number: 1, labels: [{ name: "shipwright" }] }];
    const [t] = selectPrsToLabel(prs, [cronTask(1)]);
    expect(t?.labels.map((l) => l.name)).toEqual(["cron:nightly"]);
  });

  test("empty or missing originRef gets shipwright only", () => {
    expect(
      selectPrsToLabel(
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
    expect(selectPrsToLabel(prs, [cronTask(1)])).toEqual([
      { prNumber: 1, labels: [SW] },
    ]);
  });

  test("skips PR already carrying every label", () => {
    const prs: GhOpenPr[] = [
      { number: 1, labels: [{ name: "cron:nightly" }, { name: "shipwright" }] },
    ];
    expect(selectPrsToLabel(prs, [cronTask(1)])).toEqual([]);
  });

  test("truncates label to 50 chars", () => {
    const ref = "a".repeat(80);
    const [t] = selectPrsToLabel([{ number: 1 }], [cronTask(1, ref)]);
    const cron = t?.labels[1];
    expect(cron?.name).toBe(`cron:${"a".repeat(45)}`);
    expect(cron?.name.length).toBe(50);
    expect(cron?.description).toContain(ref);
  });

  test("a truncated label already on the PR is skipped", () => {
    const ref = "a".repeat(80);
    const prs: GhOpenPr[] = [
      {
        number: 1,
        labels: [{ name: `cron:${"a".repeat(45)}` }, { name: "shipwright" }],
      },
    ];
    expect(selectPrsToLabel(prs, [cronTask(1, ref)])).toEqual([]);
  });

  test("skips PR with no linked task", () => {
    expect(selectPrsToLabel([{ number: 9 }], [cronTask(1)])).toEqual([]);
  });
});

function makeDeps(
  overrides: Partial<PrCronLabelsDeps> & {
    prs?: Record<string, GhOpenPr[]>;
    tasks?: Record<string, CronLabelTaskRecord[]>;
  } = {},
) {
  const calls: string[] = [];
  const deps: PrCronLabelsDeps = {
    getScopedRepos: () => ["o/a", "o/b"],
    ghJson: (async (args: string[]) => {
      const repo = args[args.indexOf("--repo") + 1] as string;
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
    ...overrides,
  };
  return { deps, calls };
}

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

  test("listTasksWithPr paginates and keeps only tasks with a PR", async () => {
    const urls: string[] = [];
    const deps = buildProductionDeps({
      ghJson: async () => [] as never,
      ghRun: async () => {},
      getScopedRepos: () => [],
      fetchFn: (url) => {
        urls.push(String(url));
        return urls.length === 1
          ? json({ tasks: [{ pr: 1 }, { pr: null }], nextCursor: "c1" })
          : json({ tasks: [{ pr: 2 }] });
      },
    });
    expect(await deps.listTasksWithPr("o/r")).toEqual([{ pr: 1 }, { pr: 2 }]);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("cursor=c1");
    expect(urls[0]).toContain("repo=o%2Fr");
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
});
