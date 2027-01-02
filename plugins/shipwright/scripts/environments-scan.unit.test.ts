import { describe, expect, it } from "bun:test";
import { validatePatrolDoc } from "./check-patrol-docs.ts";
import { activeEntries } from "./environments-decisions.ts";
import { ENV_GUIDANCE } from "./environments-guidance.ts";
import {
  type EnvFinding,
  isoWeekSuffix,
  planTasks,
  renderEnvironmentsDoc,
  runEnvironmentsScan,
  scanRepo,
} from "./environments-scan.ts";
import type { GitHubActionsClient } from "./readiness-api-detectors.ts";

const unused = () => Promise.reject(new Error("GitHub is not needed here"));
const unusedGitHub: GitHubActionsClient = {
  getDefaultBranch: unused,
  listCompletedRuns: unused,
  listRunJobs: unused,
  listMergedPulls: unused,
};

function finding(i: number): EnvFinding {
  return {
    id: "lockfile",
    title: `Item ${i}`,
    why: "reason",
    route: "auto",
    priority: i,
    paths: [`p${i}.json`],
  };
}

describe("renderEnvironmentsDoc", () => {
  it("renders under 150 lines with no count tables, even with many items", () => {
    const many = Array.from({ length: 400 }, (_, i) => finding(i));
    const doc = renderEnvironmentsDoc(many);
    expect(doc.trimEnd().split("\n").length).toBeLessThanOrEqual(150);
    expect(validatePatrolDoc(doc)).toEqual([]);
    expect(doc).not.toMatch(/^\s*\|/m);
  });

  it("states there are no open items when empty", () => {
    const doc = renderEnvironmentsDoc([]);
    expect(doc).toContain("No open items.");
    expect(validatePatrolDoc(doc)).toEqual([]);
  });

  it("lists highest priority first and is timestamp free", () => {
    const doc = renderEnvironmentsDoc([finding(5), finding(1)]);
    expect(doc.indexOf("Item 1")).toBeLessThan(doc.indexOf("Item 5"));
    expect(doc).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});

describe("isoWeekSuffix", () => {
  it("formats ISO weeks across a year boundary", () => {
    expect(isoWeekSuffix(new Date("2026-11-28T00:00:00Z"))).toBe("2026-W48");
    expect(isoWeekSuffix(new Date("2027-01-01T00:00:00Z"))).toBe("2026-W53");
  });
});

describe("planTasks branches", () => {
  const now = () => new Date("2026-11-28T00:00:00Z");
  const f = finding(1);

  it("derives the branch from the lowercased task id", () => {
    const [t] = planTasks([f], "acme/Widgets", [], { now });
    expect(t.branch).toBe(`fix/${t.id.toLowerCase()}`);
    expect(t.branch).toBe("fix/environments-lockfile-widgets-2026-w48");
  });

  it("gives two repos different branches for the same finding", () => {
    const [a] = planTasks([f], "acme/widgets", [], { now });
    const [b] = planTasks([f], "acme/gadgets", [], { now });
    expect(a.branch).not.toBe(b.branch);
  });

  it("gives different weeks different branches", () => {
    const [a] = planTasks([f], "acme/widgets", [], { now });
    const [b] = planTasks([f], "acme/widgets", [], {
      now: () => new Date("2026-12-07T00:00:00Z"),
    });
    expect(a.branch).not.toBe(b.branch);
  });
});

describe("planTasks follows the patrol task standard", () => {
  const tasks = planTasks(
    scanRepo({
      listFiles: () => ["package.json"],
      readFile: (p) => (p === "package.json" ? "{}" : null),
    }),
    "acme/widgets",
    [],
    { now: () => new Date("2026-11-28T00:00:00Z") },
  );
  const of = (check: string) => {
    const t = tasks.find((x) => x.id.startsWith(`environments-${check}-`));
    if (!t) throw new Error(`no ${check} task`);
    return t;
  };
  const RECOMMENDATION = /Recommendation: .+ because .+\./;

  it("gives every task acceptance criteria, a test decision, complexity and model", () => {
    expect(tasks).toHaveLength(7);
    for (const t of tasks) {
      expect(t.acceptanceCriteria.length).toBeGreaterThan(1);
      expect(t.acceptanceCriteria.at(-1)).toStartWith("Test decision: ");
      expect(Number.isInteger(t.complexity)).toBe(true);
      expect(t.complexity).toBeGreaterThanOrEqual(1);
      expect(t.complexity).toBeLessThanOrEqual(5);
      expect(["haiku", "sonnet", "opus"]).toContain(t.model);
    }
    expect(of("tool-versions")).toMatchObject({
      complexity: 1,
      model: "haiku",
    });
    expect(of("staged-canary")).toMatchObject({
      complexity: 5,
      model: "opus",
    });
  });

  it("writes verdict, evidence and risk above the Check trailer", () => {
    for (const t of tasks) {
      expect(t.description).toMatch(
        /\nVerdict: real debt\nEvidence: .+\nRisk: .+\n[\s\S]*Check: /,
      );
    }
    expect(of("lockfile").description).toContain(
      "Evidence: environments-scan read package.json: ",
    );
  });

  it("puts a blocked task's recommendation after the question", () => {
    for (const check of ["error-tracking", "structured-logging"]) {
      const t = of(check);
      expect(t.blockedReason).toStartWith("needs-review: ");
      expect(t.reasonCode).toBe("needs_review");
      expect(t.blockedReason).toMatch(RECOMMENDATION);
      expect(t.description).not.toContain("\nRecommendation: ");
    }
    expect(of("error-tracking").blockedReason).toContain("Sentry");
  });

  it("puts a plan task's recommendation in the description, and none on auto", () => {
    for (const check of [
      "preview-environment",
      "tracing-metrics",
      "staged-canary",
    ])
      expect(of(check).description).toMatch(
        /\nRecommendation: .+ because .+\./,
      );
    for (const check of ["lockfile", "tool-versions"])
      expect(of(check).description).not.toContain("Recommendation:");
  });

  it("recommends repairing the job when a met entry no longer holds", () => {
    const [t] = planTasks(
      [{ ...finding(1), route: "plan", metFailed: true }],
      "acme/widgets",
      [],
      { now: () => new Date("2026-11-28T00:00:00Z") },
    );
    expect(t.description).toMatch(/Recommendation: repair .+ because /);
  });

  it("asks for the repair, not the standard setup, when a met entry no longer holds", () => {
    for (const id of ["preview-environment", "error-tracking"] as const) {
      const g = ENV_GUIDANCE[id];
      const [t] = planTasks(
        [
          {
            ...finding(1),
            id,
            route: "review",
            choices: ["Sentry", "Rollbar"],
            metFailed: true,
          },
        ],
        "acme/widgets",
        [],
        { now: () => new Date("2026-11-28T00:00:00Z") },
      );
      expect(t.acceptanceCriteria).toEqual([
        `environments-scan no longer reports ${id}`,
        expect.stringMatching(
          /job named in the `met` entry .*passes again, or the entry names a job that does/,
        ),
        expect.stringMatching(/^Test decision: the tests that job runs/),
      ]);
      expect(t.description).not.toContain(`Risk: ${g.risk}`);
      expect(t.description).toContain("Risk: if changed, a job or entry");
      expect(t).toMatchObject({ complexity: 3, model: "sonnet" });
      expect(t.blockedReason).not.toContain("choose one of");
      expect(t.description).not.toContain("Options:");
    }
  });
});

describe("environment waivers from suppressions.yml", () => {
  const clock = { now: () => new Date("2026-11-28T03:00:00Z") };
  const entry = (check: string, extra = "status: false_positive") =>
    `  - rule: environment\n    match: { check: ${check} }\n    ${extra}\n    reason: docs only\n    addedBy: someone\n    date: 2026-01-01\n`;
  const file = (...entries: string[]) => `suppressions:\n${entries.join("")}`;
  const deferred = (expires: string) =>
    `status: accepted_risk\n    expires: ${expires}`;
  const read = (text: string | null) =>
    activeEntries(text ?? undefined, clock).waivers;

  it("returns no waivers when the file is absent or has no environment entry", () => {
    expect(read(null)).toEqual([]);
    expect(
      read(
        "suppressions:\n  - rule: posture\n    match: { path: a }\n    status: false_positive\n    reason: r\n    addedBy: a\n    date: 2026-01-01\n",
      ),
    ).toEqual([]);
  });

  it("waives permanently for false_positive and until expiry for accepted_risk", () => {
    expect(
      read(
        file(
          entry("staged-canary"),
          entry("lockfile", deferred("2026-11-28")),
          entry("error-tracking", deferred("2026-11-27")),
        ),
      ),
    ).toEqual([
      { check: "staged-canary", reason: "docs only" },
      { check: "lockfile", reason: "docs only" },
    ]);
  });

  it("keeps a multi-line reason on one line", () => {
    const text = file(entry("lockfile")).replace(
      "reason: docs only",
      "reason: |\n      docs\n      only",
    );
    expect(read(text)).toEqual([{ check: "lockfile", reason: "docs only" }]);
  });

  it("rejects an unknown check id naming the file and entry, even when expired", () => {
    for (const status of [undefined, deferred("2026-02-01")])
      expect(() =>
        read(file(entry("lockfile"), entry("bogus", status))),
      ).toThrow(
        /\.shipwright\/suppressions\.yml: suppressions\[1\]: unknown environment check "bogus"/,
      );
  });

  it("rejects an invalid file naming it", () => {
    expect(() => read("suppressions: [")).toThrow(
      /\.shipwright\/suppressions\.yml: Invalid suppressions file/,
    );
    expect(() =>
      read(file(entry("lockfile", "status: accepted_risk"))),
    ).toThrow(/\.shipwright\/suppressions\.yml: [\s\S]*expires is required/);
  });

  it("renders waived checks in a separate section", () => {
    const doc = renderEnvironmentsDoc([], {
      waivers: [{ check: "lockfile", reason: "no deps" }],
    });
    expect(doc).toContain("## Waived checks");
    expect(doc).toContain("- **lockfile** — no deps");
    expect(validatePatrolDoc(doc)).toEqual([]);
  });

  it("runEnvironmentsScan plans no task for a waived check but keeps others", async () => {
    const run = (suppressions: string | null) =>
      runEnvironmentsScan({
        repo: "acme/widgets",
        io: {
          listFiles: () => ["package.json"],
          readFile: (p) =>
            p === ".shipwright/suppressions.yml"
              ? suppressions
              : p === "package.json"
                ? "{}"
                : null,
        },
        clock,
        github: unusedGitHub,
        currentDoc: null,
        activeTasks: [],
      });
    const ids = (r: Awaited<ReturnType<typeof run>>) =>
      r.tasks.map((t) => t.id);
    const waived = await run(file(entry("preview-environment")));
    expect(ids(waived).some((i) => i.includes("preview-environment"))).toBe(
      false,
    );
    expect(waived.findings.length).toBeGreaterThan(0);
    expect(waived.metrics.findings).toBe(waived.findings.length);
    expect(
      ids(await run(null)).some((i) => i.includes("preview-environment")),
    ).toBe(true);
  });
});

describe("scanRepo shared checks", () => {
  it("files a finding when the scorer returns n/a (no recognised toolchain)", () => {
    const io = { listFiles: () => ["notes.txt"], readFile: () => "" };
    const ids = scanRepo(io).map((f) => f.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "structured-logging",
        "error-tracking",
        "tracing-metrics",
      ]),
    );
  });

  it("rejects what the scorer rejects: bare canary word and bare otel", () => {
    const files: Record<string, string> = {
      "go.mod": "module x",
      "deploy.yaml": "# canary build tag",
      "go.sum": "hotel-sdk v1",
    };
    const io = {
      listFiles: () => Object.keys(files),
      readFile: (p: string) => files[p] ?? null,
    };
    const ids = scanRepo(io).map((f) => f.id);
    expect(ids).toContain("staged-canary");
    expect(ids).toContain("tracing-metrics");
  });
});

describe("scanRepo preview-environment finding", () => {
  const scan = (files: Record<string, string>) =>
    scanRepo({
      listFiles: () => Object.keys(files),
      readFile: (p: string) => files[p] ?? null,
    }).find((f) => f.id === "preview-environment");

  it("cites the bring-up file when it exists but no CI job tests against it", () => {
    const f = scan({
      "docker-compose.yml": "services: {}",
      Tiltfile: "k8s_yaml('x')",
      ".github/workflows/ci.yml": "steps:\n  - run: bun test\n",
    });
    expect(f?.paths).toEqual(["docker-compose.yml", "Tiltfile"]);
    expect(f?.why).toBe(
      "a bring-up entry point exists but no CI job runs tests against it",
    );
  });

  it("cites up to three workflows when there is no bring-up entry point", () => {
    const f = scan({
      ".github/workflows/a.yml": "x",
      ".github/workflows/b.yml": "x",
      ".github/workflows/c.yml": "x",
      ".github/workflows/d.yml": "x",
    });
    expect(f?.paths).toEqual([
      ".github/workflows/a.yml",
      ".github/workflows/b.yml",
      ".github/workflows/c.yml",
    ]);
    expect(f?.why).toMatch(/^no bring-up entry point/);
  });

  it("files nothing when the scorer passes", () => {
    const f = scan({
      "docker-compose.yml": "services: {}",
      ".github/workflows/e2e.yml":
        "steps:\n  - run: docker compose up -d\n  - run: bunx playwright test\n",
    });
    expect(f).toBeUndefined();
  });
});
