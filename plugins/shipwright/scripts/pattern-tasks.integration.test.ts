import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Judged } from "./entropy-task.ts";
import { mapPatternFindings } from "./pattern-findings.ts";
import { planPatternTasks } from "./pattern-tasks.ts";

const CHECK = join(import.meta.dir, "pattern-check.ts");
const PLAN = join(import.meta.dir, "pattern-tasks.ts");
const REPO = "acme/widgets";
const WEEK = "2026-W50";
const BASELINE = ".shipwright/patterns/baselines/no-eval.json";

const dirs: string[] = [];
function fixture(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "pattern-tasks-"));
  dirs.push(d);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(join(d, rel), body);
  }
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const pattern = (id: string, extra = "") => `id: ${id}
kind: enforce
description: no eval
detector:
  type: forbidden-pattern
  pattern: "eval\\\\("
paths: ["src/**"]
${extra}`;

const baseline = (...entries: [string, string][]) =>
  JSON.stringify({
    version: 1,
    entries: entries.map(([file, snippet]) => ({ file, snippet })),
  });

/** One new violation in src/a.ts and one baselined violation in src/b.ts. */
const violating = (extra = "") => ({
  ".shipwright/patterns/no-eval.yml": pattern("no-eval", extra),
  "src/a.ts": "eval(alpha);\n",
  "src/b.ts": "const x = 1;\neval(beta);\n",
  [BASELINE]: baseline(["src/b.ts", "eval(beta);"]),
});

function check(repo: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", CHECK, "--repo", repo, ...args], {
    stdout: "pipe",
  });
  return { code: r.exitCode, out: JSON.parse(r.stdout.toString()) };
}

const findingsFor = (repo: string) =>
  mapPatternFindings(check(repo).out).findings;

const plan = (repo: string, active: string[] = [], week = WEEK) =>
  planPatternTasks(findingsFor(repo), REPO, week, active);

const common = {
  id: "entropy-pattern-no-eval-widgets-2026-W50",
  source: "entropy-fix",
  originKind: "cron",
  originRef: "entropy-patrol",
  repo: REPO,
  layer: "Shared",
  priority: "low",
} as const;

function expectBaselineCriteria(criteria: string[], path = BASELINE) {
  const text = criteria.join("\n");
  expect(text).toContain(`\`${path}\``);
  expect(text).toMatch(/removed from the baseline.*same PR/);
  expect(text).toContain("--update-baseline");
  expect(text).toMatch(/never add/i);
  expect(text).toContain("pattern-check.ts --repo . --defaults");
  expect(text).toContain("references/patterns");
  expect(text).toMatch(/zero new and zero stale/);
  expect(text).toMatch(/stale entry.*fails the gate/);
}

describe("pattern tasks — task shape per route", () => {
  it("auto queues a pending dev task with no human step", () => {
    const [task, ...rest] = plan(fixture(violating("route: auto\n")));
    expect(rest).toEqual([]);
    expect(task).toMatchObject({
      ...common,
      title: "Entropy fix: pattern no-eval: 1 new, 1 known, 0 stale",
      kind: "dev",
      status: "pending",
      hitl: false,
      branch: "fix/entropy-pattern-no-eval-widgets-2026-w50",
    });
    expect(task.blockedReason).toBeUndefined();
    expectBaselineCriteria(task.acceptanceCriteria);
    expect(task.description).toContain("- src/a.ts:1 — new");
    expect(task.description).toContain("- src/b.ts:2 — known");
    expect(task.description).toContain("Route: auto");
    // matched content never lands in task text
    expect(JSON.stringify(task)).not.toContain("eval(alpha)");
    expect(JSON.stringify(task)).not.toContain("eval(beta)");
  });

  it("review (and no declared route) creates a blocked needs-review dev task", () => {
    for (const extra of ["route: review\n", ""]) {
      const [task] = plan(fixture(violating(extra)));
      expect(task).toMatchObject({
        ...common,
        kind: "dev",
        status: "blocked",
        hitl: false,
        branch: "fix/entropy-pattern-no-eval-widgets-2026-w50",
      });
      expect(task.blockedReason).toStartWith("needs-review:");
      expect(task.blockedReason).toContain("Fix the listed violations now");
      expect(task.reasonCode).toBe("needs_review");
      expectBaselineCriteria(task.acceptanceCriteria);
    }
  });

  it("hitl routes to a plan task: kind prd, hitl true, no branch", () => {
    const [task] = plan(fixture(violating("route: hitl\n")));
    expect(task).toMatchObject({
      ...common,
      title: "Entropy plan: pattern no-eval: 1 new, 1 known, 0 stale",
      kind: "prd",
      status: "pending",
      hitl: true,
    });
    expect("branch" in task).toBe(false);
    expect(task.blockedReason).toBeUndefined();
    expectBaselineCriteria(task.acceptanceCriteria);
    for (const c of task.acceptanceCriteria)
      expect(c).toStartWith("Every follow-on fix task");
    expect(task.description).toContain("Route: plan");
  });

  it("namespaced default ids give slash-free ids and keep their baseline path", () => {
    const defaults = fixture({
      "layer.yml": pattern("shipwright/no-eval", "route: auto\n"),
    });
    const repo = fixture({ "src/a.ts": "eval(alpha);\n" });
    const findings = mapPatternFindings(
      check(repo, "--defaults", defaults).out,
    ).findings;
    const [task] = planPatternTasks(findings, REPO, WEEK, []);
    expect(task.id).toBe("entropy-pattern-shipwright-no-eval-widgets-2026-W50");
    expectBaselineCriteria(
      task.acceptanceCriteria,
      ".shipwright/patterns/baselines/shipwright/no-eval.json",
    );
  });

  it("queues one task per pattern in input order and ignores other findings", () => {
    const repo = fixture({
      ".shipwright/patterns/a-eval.yml": pattern("a-eval"),
      ".shipwright/patterns/b-eval.yml": pattern("b-eval"),
      "src/a.ts": "eval(alpha);\n",
    });
    const [a, b] = findingsFor(repo);
    const other = { ...a, ruleId: "dead_exports" };
    const tasks = planPatternTasks([b, other, a], REPO, WEEK, []);
    expect(tasks.map((t) => t.id)).toEqual([
      "entropy-pattern-b-eval-widgets-2026-W50",
      "entropy-pattern-a-eval-widgets-2026-W50",
    ]);
  });

  it("caps the listed locations at 20 and counts the rest", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": pattern("no-eval"),
      "src/a.ts": Array.from({ length: 23 }, (_, i) => `eval(a${i});`).join(
        "\n",
      ),
    });
    const [task] = plan(repo);
    expect(task.description).toContain("Findings (23 total):");
    expect(task.description.match(/^- src\/a\.ts/gm)).toHaveLength(20);
    expect(task.description).toContain(
      "(+3 more — re-run /entropy-fix to see all)",
    );
  });

  it("falls back to the finding's file and the default baseline path", () => {
    const [f] = findingsFor(fixture(violating()));
    const { locations: _l, baseline: _b, ...bare } = f;
    const [task] = planPatternTasks([bare], REPO, WEEK, []);
    expect(task.description).toContain("- src/a.ts:1");
    expectBaselineCriteria(task.acceptanceCriteria);
  });
});

describe("pattern tasks — dedup", () => {
  it("skips a pattern with an active task from any week", () => {
    const repo = fixture(violating("route: auto\n"));
    const [task] = plan(repo);
    expect(plan(repo, [task.id])).toEqual([]);
    expect(plan(repo, [task.id], "2026-W52")).toEqual([]);
  });

  it("does not dedup against another repo or a longer pattern id", () => {
    const repo = fixture(violating("route: auto\n"));
    const active = [
      "entropy-pattern-no-eval-widgets-api-2026-W50",
      "entropy-pattern-no-eval-extra-widgets-2026-W50",
    ];
    expect(plan(repo, active)).toHaveLength(1);
  });
});

describe("pattern tasks — a stale baseline entry fails the gate", () => {
  it("fixing the code alone fails; removing the entry passes", () => {
    const repo = fixture(violating("route: auto\n"));
    writeFileSync(join(repo, "src/a.ts"), "parse(alpha);\n");
    writeFileSync(join(repo, "src/b.ts"), "parse(beta);\n");

    const stale = check(repo);
    expect(stale.code).toBe(1);
    expect(stale.out.totals).toEqual({
      new: 0,
      known: 0,
      stale: 1,
      exempted: 0,
      staleExemptions: 0,
    });
    // still queued work: the task names the stale entry
    expect(plan(repo)[0].description).toContain("- src/b.ts — stale");

    expect(check(repo, "--update-baseline").code).toBe(0);
    expect(check(repo).code).toBe(0);
    expect(JSON.parse(readFileSync(join(repo, BASELINE), "utf-8"))).toEqual({
      version: 1,
      entries: [],
    });
    expect(plan(repo)).toEqual([]);
  });

  it("--update-baseline never absorbs an unfixed new violation", () => {
    const repo = fixture(violating("route: auto\n"));
    expect(check(repo, "--update-baseline").code).toBe(1);
    expect(check(repo).out.totals).toEqual({
      new: 1,
      known: 1,
      stale: 0,
      exempted: 0,
      staleExemptions: 0,
    });
  });
});

describe("pattern-tasks CLI", () => {
  const run = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", PLAN, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: r.exitCode,
      stdout: r.stdout.toString(),
      stderr: r.stderr.toString(),
    };
  };

  it("reads a handoff file or a bare array and dedups with --active", () => {
    const findings = findingsFor(fixture(violating("route: auto\n")));
    const d = fixture({
      "handoff.json": JSON.stringify({ repo: REPO, findings }),
      "array.json": JSON.stringify(findings),
      "active.json": JSON.stringify([common.id]),
    });
    for (const file of ["handoff.json", "array.json"]) {
      const r = run(join(d, file), "--repo", REPO, "--week", WEEK);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual(
        planPatternTasks(findings, REPO, WEEK, []),
      );
    }
    const deduped = run(
      join(d, "array.json"),
      "--repo",
      REPO,
      "--active",
      join(d, "active.json"),
    );
    expect(JSON.parse(deduped.stdout)).toEqual([]);
  });

  it("defaults --week to the current ISO week", () => {
    const d = fixture({
      "f.json": JSON.stringify(findingsFor(fixture(violating()))),
    });
    const r = run(join(d, "f.json"), "--repo", REPO);
    expect(JSON.parse(r.stdout)[0].id).toMatch(
      /^entropy-pattern-no-eval-widgets-\d{4}-W\d{2}$/,
    );
  });

  it("exits 2 on a usage error", () => {
    const d = fixture({
      "f.json": "[]",
      "bad.json": "{",
      "shape.json": "{}",
    });
    const f = join(d, "f.json");
    for (const args of [
      [],
      [f],
      [f, "--repo", "widgets"],
      [f, "--repo", REPO, "--week", "50"],
      [f, "--repo", REPO, "--active"],
      [f, "--repo", REPO, "--active", join(d, "shape.json")],
      [f, "--repo", REPO, "--nope"],
      [join(d, "bad.json"), "--repo", REPO],
      [join(d, "shape.json"), "--repo", REPO],
      [join(d, "missing.json"), "--repo", REPO],
    ]) {
      const r = run(...args);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("usage: pattern-tasks.ts");
    }
  });
});

describe("pattern tasks — patrol task standard", () => {
  const judgedPlan = (extra: string, judged?: Judged) =>
    planPatternTasks(
      findingsFor(fixture(violating(extra))).map((f) => ({ ...f, judged })),
      REPO,
      WEEK,
      [],
    )[0];

  it("carries a test decision, complexity, model and the three lines", () => {
    const task = judgedPlan("route: auto\n");
    expect(task.acceptanceCriteria.join("\n")).toContain("Test decision:");
    expect(task.complexity).toBe(2);
    expect(task.model).toBe("haiku");
    expect(task.description).toMatch(
      /\nVerdict: real debt\nEvidence: deterministic pattern check [^\n]*2 location[^\n]*src\/a\.ts:1[^\n]*Nothing beyond the check was read or confirmed\.\nRisk: [^\n]+\n\nRule: pattern:no-eval /,
    );
  });

  it("scales complexity with the number of files", () => {
    const repo = fixture({
      ".shipwright/patterns/no-eval.yml": pattern("no-eval"),
      ...Object.fromEntries(
        Array.from({ length: 6 }, (_, i) => [`src/f${i}.ts`, "eval(x);\n"]),
      ),
    });
    const [task] = plan(repo);
    expect(task.complexity).toBe(4);
    expect(task.model).toBe("sonnet");
  });

  it("recommends in blockedReason for review and in the description for hitl", () => {
    expect(judgedPlan("route: review\n").blockedReason).toMatch(
      /^needs-review: .+Fix the listed violations now, or defer\? Recommendation: .+ because .+\.$/,
    );
    const hitl = judgedPlan("route: hitl\n");
    expect(hitl.description).toMatch(
      /\nRecommendation: .+ because .+\.\n\nRule: /,
    );
  });

  it("escalates a judged hit and never lowers the pattern's route", () => {
    expect(judgedPlan("route: auto\n", { route: "plan" })).toMatchObject({
      kind: "prd",
      hitl: true,
    });
    expect(judgedPlan("route: review\n", { route: "auto" }).status).toBe(
      "blocked",
    );
    for (const route of ["auto", "review"] as const)
      expect(judgedPlan("route: hitl\n", { route }).kind).toBe("prd");
  });

  it("files a false alarm for a person, without the baseline criteria", () => {
    const task = judgedPlan("route: auto\n", {
      verdict: "false alarm",
      evidence: "Read src/a.ts:1.",
      proposal: "patternExemptions: [{pattern: no-eval}]",
    });
    expect(task.status).toBe("blocked");
    expect(task.description).toContain(
      "patternExemptions: [{pattern: no-eval}]",
    );
    expect(task.description).toContain("Route: review");
    expect(task.acceptanceCriteria.join("\n")).not.toContain(
      "--update-baseline",
    );
  });

  it("the CLI passes judged input through and exits 2 when it is invalid", () => {
    const findings = findingsFor(fixture(violating("route: auto\n")));
    const d = fixture({
      "ok.json": JSON.stringify([
        { ...findings[0], judged: { route: "review" } },
      ]),
      "bad.json": JSON.stringify([
        { ...findings[0], judged: { verdict: "false alarm" } },
      ]),
    });
    const spawn = (file: string) =>
      Bun.spawnSync(["bun", PLAN, join(d, file), "--repo", REPO], {
        stdout: "pipe",
        stderr: "pipe",
      });
    expect(JSON.parse(spawn("ok.json").stdout.toString())[0].status).toBe(
      "blocked",
    );
    const bad = spawn("bad.json");
    expect(bad.exitCode).toBe(2);
    expect(bad.stderr.toString()).toContain("judged");
  });
});
