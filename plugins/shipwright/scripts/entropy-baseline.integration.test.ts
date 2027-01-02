import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type BaselineFinding,
  isoWeek,
  planBaselineTasks,
  scanBaseline,
} from "./entropy-baseline";
import type { Judged } from "./entropy-task";

const dirs: string[] = [];
function fixture(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "entropy-baseline-"));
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

const bare = {
  "package.json": JSON.stringify({ name: "x", devDependencies: {} }),
  "src/index.js": "export const a = 1;\n",
};
const week = isoWeek(new Date("2026-11-28T00:00:00Z"));

describe("entropy baseline — repo with no repo-specific principles", () => {
  it("reports a missing formatter and missing pre-commit hooks", () => {
    const ids = scanBaseline(fixture(bare)).map((f) => f.ruleId);
    expect(ids).toContain("tooling_formatter");
    expect(ids).toContain("tooling_pre_commit");
    expect(ids).toContain("tooling_linter");
    expect(ids).toContain("tooling_ci_lint_typecheck");
  });

  it("routes formatter and pre-commit as auto, via the task-store task shape", () => {
    const findings = scanBaseline(fixture(bare));
    const tasks = planBaselineTasks(findings, "acme/widgets", week, []);
    for (const rule of ["tooling_formatter", "tooling_pre_commit"]) {
      const t = tasks.find((x) => x.id.startsWith(`entropy-${rule}-`));
      expect(findings.find((f) => f.ruleId === rule)?.route).toBe("auto");
      expect(t?.status).toBe("pending");
      expect(t?.hitl).toBe(false);
      expect(t?.originRef).toBe("entropy-patrol");
    }
  });

  it("prescribes the Lefthook standard in the pre-commit fix task, still auto", () => {
    const findings = scanBaseline(fixture(bare));
    const tasks = planBaselineTasks(findings, "acme/widgets", week, []);
    const t = tasks.find((x) => x.id.startsWith("entropy-tooling_pre_commit-"));
    expect(t?.hitl).toBe(false);
    expect(t?.status).toBe("pending");
    expect(t?.title).not.toContain("Lefthook");
    expect(t?.title.length ?? 0).toBeLessThan(120);
    const text = `${t?.description}`;
    expect(text).toMatch(/Fix guidance:[^\n]*Lefthook/);
    expect(text).toContain("Lefthook");
    expect(text).toMatch(/format and lint/);
    expect(text).toMatch(/secret scan/);
    expect(text).toMatch(/no network/i);
    expect(text).toMatch(/pre-push type check/);
    expect(text).toMatch(/every check a hook runs must also run in CI/);
    expect(text).toMatch(/add any missing CI step/);
    expect(text).not.toMatch(/add pre-commit hooks/i);
    const other = tasks.filter(
      (x) => !x.id.startsWith("entropy-tooling_pre_commit-"),
    );
    expect(other.length).toBeGreaterThan(0);
    for (const o of other) expect(o.description).not.toContain("Lefthook");
  });

  it("reports nothing for a fully configured repo", () => {
    const d = fixture({
      "package.json": JSON.stringify({ name: "x" }),
      "biome.json": "{}",
      ".husky/pre-commit": "bun run lint\ngitleaks protect --staged",
      ".github/workflows/ci.yml": "steps:\n  - run: bunx biome check .\n",
    });
    expect(scanBaseline(d)).toEqual([]);
  });

  it("detects typescript and a missing type checker in CI", () => {
    const d = fixture({
      "package.json": JSON.stringify({ devDependencies: { typescript: "5" } }),
      "biome.json": "{}",
      ".husky/pre-commit": "bun run lint\ngitleaks protect --staged",
      ".github/workflows/ci.yml": "run: biome check\n",
    });
    const ids = scanBaseline(d).map((f) => f.ruleId);
    expect(ids).toContain("tooling_type_checker");
    expect(ids).toContain("tooling_ci_lint_typecheck");
  });
});

describe("entropy baseline — stricter mode routes to review", () => {
  const ts = {
    "package.json": JSON.stringify({ name: "x" }),
    "tsconfig.json":
      '{ // comment\n "compilerOptions": { "target": "es2022" }, }',
    "biome.json": "{}",
    ".husky/pre-commit": "bun run lint\ngitleaks protect --staged",
    ".github/workflows/ci.yml": "run: biome check && tsc --noEmit\n",
  };

  it("flags strict-off as review, blocked with needs-review, never auto", () => {
    const findings = scanBaseline(fixture(ts));
    expect(findings.map((f) => f.ruleId)).toEqual(["tooling_stricter_mode"]);
    expect(findings[0].route).toBe("review");
    const [task] = planBaselineTasks(findings, "acme/widgets", week, []);
    expect(task.status).toBe("blocked");
    expect(task.blockedReason?.startsWith("needs-review:")).toBe(true);
    expect(task.reasonCode).toBe("needs_review");
    expect(task.hitl).toBe(false);
  });

  it("does not flag when strict is on", () => {
    const d = fixture({
      ...ts,
      "tsconfig.json": '{"compilerOptions":{"strict":true}}',
    });
    expect(scanBaseline(d)).toEqual([]);
  });

  it("flags strict-off when strings contain comment-like sequences", () => {
    const d = fixture({
      ...ts,
      "package.json": JSON.stringify({ devDependencies: { typescript: "5" } }),
      "tsconfig.json":
        '{"compilerOptions":{"paths":{"@/*":["./src/*"]}},"include":["src/**/*"]}',
    });
    expect(scanBaseline(d).map((f) => f.ruleId)).toEqual([
      "tooling_stricter_mode",
    ]);
  });

  it("keeps comment-like sequences inside strings while stripping real comments", () => {
    const d = fixture({
      ...ts,
      "tsconfig.json":
        '{\n  // line comment\n  "compilerOptions": { /* block */ "strict": true, "baseUrl": "http://x/*y*/", },\n  "include": ["src/**/*",],\n}',
    });
    expect(scanBaseline(d)).toEqual([]);
  });
});

describe("entropy baseline — idempotent re-run", () => {
  it("yields identical findings and queues no duplicate tasks", () => {
    const d = fixture(bare);
    const first = scanBaseline(d);
    expect(scanBaseline(d)).toEqual(first);
    const tasks = planBaselineTasks(first, "acme/widgets", week, []);
    expect(tasks.length).toBe(first.length);
    const again = planBaselineTasks(
      first,
      "acme/widgets",
      week,
      tasks.map((t) => t.id),
    );
    expect(again).toEqual([]);
    // a later week still dedups against the still-active task
    expect(
      planBaselineTasks(
        first,
        "acme/widgets",
        "2026-W50",
        tasks.map((t) => t.id),
      ),
    ).toEqual([]);
  });

  it("does not dedup across repos whose slugs share a prefix", () => {
    const findings = scanBaseline(fixture(bare));
    const apiTasks = planBaselineTasks(findings, "acme/widgets-api", week, []);
    const tasks = planBaselineTasks(
      findings,
      "acme/widgets",
      week,
      apiTasks.map((t) => t.id),
    );
    expect(tasks.length).toBe(findings.length);
    expect(tasks.every((t) => t.id.includes("-widgets-2026-W"))).toBe(true);
  });
});

describe("entropy baseline — other toolchains", () => {
  it("python without ruff/mypy is flagged; go/rust built-ins are not", () => {
    const py = scanBaseline(
      fixture({ "pyproject.toml": "[project]\nname='x'\n" }),
    );
    expect(py.map((f) => f.ruleId)).toContain("tooling_type_checker");
    const go = scanBaseline(fixture({ "go.mod": "module x\n" })).map(
      (f) => f.ruleId,
    );
    expect(go).toContain("tooling_linter");
    expect(go).not.toContain("tooling_formatter");
    expect(go).not.toContain("tooling_type_checker");
  });

  it("returns nothing when no toolchain is detected", () => {
    expect(scanBaseline(fixture({ "README.md": "hi" }))).toEqual([]);
  });
});

const RANK = { auto: 0, review: 1, plan: 2 };
const routeOf = (description: string) =>
  description.match(/Route: (\w+)$/)?.[1] as keyof typeof RANK;

/** The bare fixture's formatter finding (rule route auto), with agent judgment. */
function judgedFormatter(judged?: Judged) {
  const f = scanBaseline(fixture(bare)).find(
    (x) => x.ruleId === "tooling_formatter",
  ) as BaselineFinding;
  const [task] = planBaselineTasks(
    [{ ...f, judged }],
    "acme/widgets",
    week,
    [],
  );
  return task;
}

describe("entropy baseline — tasks follow the patrol task standard", () => {
  it("carries criteria with a test decision, complexity, model and the three lines", () => {
    const tasks = planBaselineTasks(
      scanBaseline(fixture(bare)),
      "acme/widgets",
      week,
      [],
    );
    for (const t of tasks) {
      expect(t.acceptanceCriteria.join("\n")).toContain("Test decision:");
      expect([1, 2, 3, 4, 5]).toContain(t.complexity);
      expect(["haiku", "sonnet", "opus"]).toContain(t.model);
      expect(t.priority).toBe("low");
      expect(t.description).toMatch(
        /\nVerdict: real debt\nEvidence: [^\n]+\nRisk: [^\n]+\n\nRule: tooling_[^\n]+$/,
      );
    }
  });

  it("without judged input cites only the scan as evidence", () => {
    const task = judgedFormatter();
    expect(task.description).toMatch(
      /Evidence: deterministic baseline scan .*tooling_formatter.*Nothing beyond the scan was read or confirmed/,
    );
  });

  it("merges the agent's judgment", () => {
    const task = judgedFormatter({
      evidence: "Read package.json:1; no format script.",
      risk: "Reformatting touches every file.",
      acceptanceCriteria: ["Pattern rule X holds."],
    });
    expect(task.description).toContain(
      "Evidence: Read package.json:1; no format script.\nRisk: Reformatting touches every file.",
    );
    expect(task.acceptanceCriteria).toContain("Pattern rule X holds.");
    expect(task.status).toBe("pending");
  });

  it("puts a recommendation after the question of a review task", () => {
    const [task] = planBaselineTasks(
      [
        {
          ...(scanBaseline(fixture(bare))[0] as BaselineFinding),
          ruleId: "tooling_stricter_mode",
          route: "review",
        },
      ],
      "acme/widgets",
      week,
      [],
    );
    expect(task.blockedReason).toMatch(
      /^needs-review: .+\? Recommendation: .+ because .+\.$/,
    );
  });

  it("escalates an auto finding to review with the supplied recommendation", () => {
    const task = judgedFormatter({
      route: "review",
      recommendation: "Recommendation: use Biome because it also lints.",
    });
    expect(task.status).toBe("blocked");
    expect(task.hitl).toBe(false);
    expect(task.blockedReason).toEndWith(
      "? Recommendation: use Biome because it also lints.",
    );
    expect(routeOf(task.description)).toBe("review");
  });

  it("escalates to plan: prd, hitl, no branch, recommendation in the description", () => {
    const task = judgedFormatter({ route: "plan" });
    expect(task).toMatchObject({
      kind: "prd",
      status: "pending",
      hitl: true,
    });
    expect("branch" in task).toBe(false);
    expect(task.blockedReason).toBeUndefined();
    expect(task.title).toStartWith("Entropy plan: ");
    expect(task.description).toMatch(
      /\nRecommendation: .+ because .+\.\n\nRule: /,
    );
    for (const c of task.acceptanceCriteria)
      expect(c).toStartWith("Every follow-on fix task");
  });

  it("plans a tooling fix that adds a blocking CI check, and bars auto tasks from adding one", () => {
    const findings = scanBaseline(fixture(bare));
    for (const rule of ["tooling_ci_lint_typecheck", "tooling_pre_commit"]) {
      const f = findings.find((x) => x.ruleId === rule) as BaselineFinding;
      const plan = (judged?: Judged) =>
        planBaselineTasks([{ ...f, judged }], "acme/widgets", week, [])[0];
      expect(plan({ route: "plan" })).toMatchObject({
        kind: "prd",
        status: "pending",
        hitl: true,
      });
      const auto = plan();
      expect(routeOf(auto.description)).toBe("auto");
      expect(auto.description).toContain(
        "A new CI check that can fail a pull request needs a person to plan it first.",
      );
      expect(auto.description).toMatch(/route is `auto`[^\n]*do not add it/);
    }
  });

  it("never lowers a rule's route", () => {
    for (const rule of ["auto", "review"] as const) {
      for (const judged of ["auto", "review", "plan", "hitl"] as const) {
        const f = scanBaseline(fixture(bare))[0] as BaselineFinding;
        const [task] = planBaselineTasks(
          [{ ...f, route: rule, judged: { route: judged } }],
          "acme/widgets",
          week,
          [],
        );
        const asked = judged === "hitl" ? "plan" : judged;
        expect(RANK[routeOf(task.description)]).toBe(
          Math.max(RANK[rule], RANK[asked]),
        );
      }
    }
  });

  it("never routes a false alarm or rule weakness auto, and shows the change", () => {
    for (const verdict of ["false alarm", "rule weakness"] as const) {
      const task = judgedFormatter({
        verdict,
        route: "auto",
        evidence: "Read dprint.jsonc:1, a formatter config.",
        proposal: "suppressions: [{rule: entropy, symbol: formatter}]",
      });
      expect(task.status).toBe("blocked");
      expect(task.blockedReason).toStartWith("needs-review:");
      expect(task.blockedReason).toMatch(/Recommendation: .+ because .+\.$/);
      expect(task.description).toContain(`Verdict: ${verdict}`);
      expect(task.description).toContain(
        "suppressions: [{rule: entropy, symbol: formatter}]",
      );
      const criteria = task.acceptanceCriteria.join("\n");
      expect(criteria).toContain("Test decision:");
      expect(criteria).toContain("proposed");
    }
  });

  it("rejects judged input it cannot file truthfully", () => {
    for (const judged of [
      { verdict: "false alarm" },
      { verdict: "rule weakness", evidence: "read it" },
      { verdict: "false alarm", proposal: "x" },
      { verdict: "nonsense" },
      { route: "never" },
      { recommendation: "just do it" },
      { acceptanceCriteria: "one" },
      { evidence: " " },
    ])
      expect(() => judgedFormatter(judged as unknown as Judged)).toThrow(
        /judged/,
      );
  });
});

describe("entropy-baseline plan CLI", () => {
  const SCRIPT = join(import.meta.dir, "entropy-baseline.ts");
  const run = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", SCRIPT, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: r.exitCode,
      stdout: r.stdout.toString(),
      stderr: r.stderr.toString(),
    };
  };

  it("plans tooling findings with their judged input and ignores the rest", () => {
    const findings = scanBaseline(fixture(bare)).map((f) => ({
      ...f,
      judged: { evidence: "Read package.json." },
    }));
    const d = fixture({
      "f.json": JSON.stringify({
        findings: [...findings, { ruleId: "dead_exports" }],
      }),
      "active.json": JSON.stringify([
        "entropy-tooling_linter-widgets-2026-W01",
      ]),
    });
    const r = run(
      "plan",
      join(d, "f.json"),
      "--repo",
      "acme/widgets",
      "--week",
      week,
      "--active",
      join(d, "active.json"),
    );
    expect(r.code).toBe(0);
    const tasks = JSON.parse(r.stdout);
    expect(tasks).toEqual(
      planBaselineTasks(findings, "acme/widgets", week, [
        "entropy-tooling_linter-widgets-2026-W01",
      ]),
    );
    expect(tasks[0].description).toContain("Evidence: Read package.json.");
  });

  it("exits 2 on a usage error", () => {
    const d = fixture({ "f.json": "[]" });
    for (const args of [
      ["plan"],
      ["plan", join(d, "f.json")],
      ["plan", join(d, "missing.json"), "--repo", "acme/widgets"],
      ["nope"],
    ]) {
      const r = run(...args);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("entropy-baseline.ts");
    }
  });
});
