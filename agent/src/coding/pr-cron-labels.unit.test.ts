import { describe, expect, test } from "bun:test";
import {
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

describe("selectPrsToLabel", () => {
  test("labels a cron-originated PR", () => {
    expect(selectPrsToLabel([{ number: 1 }], [cronTask(1)])).toEqual([
      {
        prNumber: 1,
        label: "cron:nightly",
        description: "Opened by the Shipwright nightly cron job",
      },
    ]);
  });

  test("skips non-cron originKind", () => {
    const t = { pr: 1, originKind: "document", originRef: "x" };
    expect(selectPrsToLabel([{ number: 1 }], [t])).toEqual([]);
  });

  test("skips empty or missing originRef", () => {
    expect(
      selectPrsToLabel(
        [{ number: 1 }, { number: 2 }, { number: 3 }],
        [
          { pr: 1, originKind: "cron", originRef: "" },
          { pr: 2, originKind: "cron", originRef: null },
          { pr: 3, originKind: "cron" },
        ],
      ),
    ).toEqual([]);
  });

  test("skips already-labelled PR", () => {
    const prs: GhOpenPr[] = [{ number: 1, labels: [{ name: "cron:nightly" }] }];
    expect(selectPrsToLabel(prs, [cronTask(1)])).toEqual([]);
  });

  test("truncates label to 50 chars", () => {
    const ref = "a".repeat(80);
    const [t] = selectPrsToLabel([{ number: 1 }], [cronTask(1, ref)]);
    expect(t?.label).toBe(`cron:${"a".repeat(45)}`);
    expect(t?.label.length).toBe(50);
    expect(t?.description).toContain(ref);
  });

  test("a truncated label already on the PR is skipped", () => {
    const ref = "a".repeat(80);
    const prs: GhOpenPr[] = [
      { number: 1, labels: [{ name: `cron:${"a".repeat(45)}` }] },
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
    addLabel: async (repo, pr, name) => {
      calls.push(`add:${repo}#${pr}:${name}`);
    },
    ...overrides,
  };
  return { deps, calls };
}

describe("runPrCronLabels", () => {
  test("creates label then applies it", async () => {
    const { deps, calls } = makeDeps({
      getScopedRepos: () => ["o/a"],
      prs: { "o/a": [{ number: 5 }] },
      tasks: { "o/a": [cronTask(5)] },
    });
    await runPrCronLabels(deps);
    expect(calls).toEqual([
      "gh:o/a",
      "create:o/a:cron:nightly",
      "add:o/a#5:cron:nightly",
    ]);
  });

  test("makes no label calls when nothing needs labelling", async () => {
    const { deps, calls } = makeDeps({
      prs: { "o/a": [{ number: 5, labels: [{ name: "cron:nightly" }] }] },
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
    expect(calls).toContain("add:o/b#7:cron:nightly");
  });

  test("isolates per-PR failures", async () => {
    const { deps, calls } = makeDeps({
      getScopedRepos: () => ["o/a"],
      prs: { "o/a": [{ number: 1 }, { number: 2 }] },
      tasks: { "o/a": [cronTask(1), cronTask(2)] },
      createLabel: async (_r, _n) => {
        if (calls.filter((c) => c.startsWith("create")).length === 0) {
          calls.push("create:fail");
          throw new Error("nope");
        }
        calls.push("create:ok");
      },
    });
    await runPrCronLabels(deps);
    expect(calls).toContain("create:fail");
    expect(calls).toContain("add:o/a#2:cron:nightly");
    expect(calls).not.toContain("add:o/a#1:cron:nightly");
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
