import { describe, expect, it } from "bun:test";
import { validatePatrolDoc } from "./check-patrol-docs.ts";
import {
  type EnvFinding,
  isoWeekSuffix,
  loadWaivers,
  planTasks,
  renderEnvironmentsDoc,
  runEnvironmentsScan,
  scanRepo,
} from "./environments-scan.ts";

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

describe("waivers", () => {
  const io = (file: string | null) => ({
    listFiles: () => [],
    readFile: (p: string) =>
      p === "docs/patrols/environments-waivers.json" ? file : null,
  });

  it("returns no waivers when the file is absent", () => {
    expect(loadWaivers(io(null))).toEqual([]);
  });

  it("parses valid waivers", () => {
    const w = loadWaivers(
      io(JSON.stringify({ waivers: [{ check: "staged-canary", reason: "docs only" }] })),
    );
    expect(w).toEqual([{ check: "staged-canary", reason: "docs only" }]);
  });

  it("rejects bad JSON, unknown ids and missing reasons naming file and entry", () => {
    expect(() => loadWaivers(io("{nope"))).toThrow(/environments-waivers\.json.*invalid JSON/);
    expect(() =>
      loadWaivers(io(JSON.stringify({ waivers: [{ check: "bogus", reason: "x" }] }))),
    ).toThrow(/environments-waivers\.json: waivers\[0\].*bogus/);
    expect(() =>
      loadWaivers(io(JSON.stringify({ waivers: [{ check: "lockfile", reason: " " }] }))),
    ).toThrow(/waivers\[0\] \(lockfile\): missing reason/);
    expect(() =>
      loadWaivers(io(JSON.stringify({ waivers: [{ check: "lockfile" }] }))),
    ).toThrow(/waivers\[0\] \(lockfile\): missing reason/);
  });

  it("renders waived checks in a separate section", () => {
    const doc = renderEnvironmentsDoc([], [{ check: "lockfile", reason: "no deps" }]);
    expect(doc).toContain("## Waived checks");
    expect(doc).toContain("- **lockfile** — no deps");
    expect(validatePatrolDoc(doc)).toEqual([]);
  });

  it("runEnvironmentsScan plans no task for a waived check but keeps others", () => {
    const run = (waiverFile: string | null) =>
      runEnvironmentsScan({
        repo: "acme/widgets",
        io: {
          listFiles: () => ["package.json"],
          readFile: (p) =>
            p === "docs/patrols/environments-waivers.json"
              ? waiverFile
              : p === "package.json"
                ? "{}"
                : null,
        },
        clock: { now: () => new Date("2026-11-28T03:00:00Z") },
        currentDoc: null,
        activeTasks: [],
      });
    const ids = (r: ReturnType<typeof run>) => r.tasks.map((t) => t.id);
    const waived = run(
      JSON.stringify({ waivers: [{ check: "preview-environment", reason: "no service" }] }),
    );
    expect(ids(waived).some((i) => i.includes("preview-environment"))).toBe(false);
    expect(waived.findings.length).toBeGreaterThan(0);
    expect(ids(run(null)).some((i) => i.includes("preview-environment"))).toBe(true);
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
