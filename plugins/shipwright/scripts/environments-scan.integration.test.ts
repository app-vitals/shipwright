import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type ActiveTask,
  dirIO,
  planTasks,
  renderEnvironmentsDoc,
  runEnvironmentsScan,
} from "./environments-scan.ts";
import type { GitHubActionsClient } from "./readiness-api-detectors.ts";

const clock = { now: () => new Date("2026-11-28T03:00:00Z") };
const unused = () => Promise.reject(new Error("GitHub is not needed here"));
const github: GitHubActionsClient = {
  getDefaultBranch: unused,
  listCompletedRuns: unused,
  listRunJobs: unused,
  listMergedPulls: unused,
};
let root: string;

function put(rel: string, content: string): void {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "env-scan-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function bareRepo(): void {
  put("package.json", JSON.stringify({ name: "x", scripts: { test: "t" } }));
  put(
    ".github/workflows/ci.yml",
    "jobs:\n  test:\n    steps:\n      - run: npm test\n",
  );
}

const run = (currentDoc: string | null, active: ActiveTask[] = []) =>
  runEnvironmentsScan({
    repo: "acme/widgets",
    io: dirIO(root),
    clock,
    github,
    currentDoc,
    activeTasks: active,
  });

describe("environments-scan on fixture repos", () => {
  it("reports a missing preview environment for plan and error tracking for review", async () => {
    bareRepo();
    const r = await run(null);
    const preview = r.findings.find((f) => f.id === "preview-environment");
    const errors = r.findings.find((f) => f.id === "error-tracking");
    expect(preview?.route).toBe("plan");
    expect(errors?.route).toBe("review");
    expect(errors?.choices?.length).toBeGreaterThan(1);
    const byId = Object.fromEntries(
      r.tasks.map((t) => [t.id.split("-2026")[0], t]),
    );
    expect(byId["environments-preview-environment-widgets"].kind).toBe("prd");
    expect(byId["environments-preview-environment-widgets"].hitl).toBe(true);
    expect(byId["environments-error-tracking-widgets"].status).toBe("blocked");
    expect(
      byId["environments-error-tracking-widgets"].blockedReason,
    ).toStartWith("needs-review:");
    expect(byId["environments-lockfile-widgets"].status).toBe("pending");
    for (const t of r.tasks) {
      expect(t.description).toContain("Verdict: real debt");
      expect(t.description).toContain("Risk: ");
      expect(t.acceptanceCriteria.at(-1)).toStartWith("Test decision: ");
    }
    expect(byId["environments-error-tracking-widgets"].blockedReason).toMatch(
      /Recommendation: .+ because /,
    );
    expect(r.materiallyChanged).toBe(true);
  });

  it("passes a fully equipped repo", async () => {
    put(
      "package.json",
      JSON.stringify({
        dependencies: {
          pino: "1",
          "@sentry/node": "1",
          "@opentelemetry/api": "1",
        },
        scripts: { up: "docker compose up" },
      }),
    );
    put("bun.lock", "");
    put(".tool-versions", "bun 1.3");
    put("compose.yaml", "services: {}");
    put(
      ".github/workflows/ci.yml",
      "jobs:\n  e2e:\n    steps:\n      - run: docker compose up -d\n      - run: bun run e2e\n  staging:\n    environment: staging\n    steps:\n      - run: deploy staging\n  prod:\n    environment: production\n    steps:\n      - run: deploy production\n",
    );
    const r = await run(renderEnvironmentsDoc([]));
    expect(r.findings).toEqual([]);
    expect(r.metrics.outcome).toBe("no_op");
  });

  it("opens no PR and queues no duplicate tasks on an unchanged repo", async () => {
    bareRepo();
    const first = await run(null);
    const active: ActiveTask[] = first.tasks.map((t) => ({
      id: t.id,
      status: t.status,
    }));
    const second = await run(first.doc, active);
    expect(second.materiallyChanged).toBe(false);
    expect(second.tasks).toEqual([]);
    expect(second.metrics.outcome).toBe("no_op");
    // a later week still dedups against the already-active tasks
    const later = planTasks(second.findings, "acme/widgets", active, {
      now: () => new Date("2026-12-10T00:00:00Z"),
    });
    expect(later).toEqual([]);
  });
});

describe("environments-fix routing (planned tasks)", () => {
  it("queues the preview plan task as prd + hitl with guidance and no repo-specific reference", async () => {
    bareRepo();
    const t = (await run(null)).tasks.find((x) =>
      x.id.startsWith("environments-preview-environment-"),
    );
    expect(t?.kind).toBe("prd");
    expect(t?.hitl).toBe(true);
    expect(t?.description).toContain("**To pass:**");
    expect(t?.description).toContain("compose");
    for (const gone of [
      "docs/preview-environment.md",
      "scripts/preview-env.ts",
      "app-vitals/shipwright",
      "throwaway cluster",
    ])
      expect(t?.description).not.toContain(gone);
  });
});

describe("environments waivers", () => {
  const FILE = ".shipwright/suppressions.yml";
  const REASON = "markdown-only repo";
  const permanent = ["status: false_positive"];
  const deferred = (expires: string) => [
    "status: accepted_risk",
    `expires: ${expires}`,
  ];
  const waive = (checks: string[], status: string[] = permanent) =>
    put(
      FILE,
      `suppressions:\n${checks
        .map((check) =>
          [
            "  - rule: environment",
            `    match: { check: ${check} }`,
            ...status.map((l) => `    ${l}`),
            `    reason: ${REASON}`,
            "    addedBy: someone",
            "    date: 2026-01-01",
            "",
          ].join("\n"),
        )
        .join("")}`,
    );
  const has = (r: Awaited<ReturnType<typeof run>>, check: string) => ({
    finding: r.findings.some((f) => f.id === check),
    task: r.tasks.some((t) => t.id.startsWith(`environments-${check}-`)),
  });
  const gone = { finding: false, task: false };
  const present = { finding: true, task: true };

  it("does not create a waived finding, and creates it again once the waiver is removed", async () => {
    bareRepo();
    waive(["preview-environment", "error-tracking"]);
    const waived = await run(null);
    expect(has(waived, "preview-environment")).toEqual(gone);
    expect(has(waived, "error-tracking")).toEqual(gone);
    expect(has(waived, "lockfile")).toEqual(present);
    expect(waived.doc).toContain("## Waived checks");
    expect(waived.doc).toContain(`- **error-tracking** — ${REASON}`);
    expect(waived.violations).toEqual([]);

    rmSync(join(root, FILE));
    const after = await run(waived.doc);
    expect(after.materiallyChanged).toBe(true);
    expect(has(after, "error-tracking")).toEqual(present);
    expect(after.findings.length).toBe(waived.findings.length + 2);
  });

  it("keeps a false_positive waiver for good", async () => {
    bareRepo();
    waive(["error-tracking"]);
    const r = await runEnvironmentsScan({
      repo: "acme/widgets",
      io: dirIO(root),
      clock: { now: () => new Date("2040-01-01T00:00:00Z") },
      github,
      currentDoc: null,
      activeTasks: [],
    });
    expect(has(r, "error-tracking")).toEqual(gone);
    expect(r.doc).toContain(`- **error-tracking** — ${REASON}`);
  });

  it("waives an accepted_risk check while it has not expired", async () => {
    bareRepo();
    waive(["error-tracking"], deferred("2026-11-28"));
    const r = await run(null);
    expect(has(r, "error-tracking")).toEqual(gone);
    expect(r.waivers).toEqual([{ check: "error-tracking", reason: REASON }]);
  });

  it("shows the check again once an accepted_risk waiver has expired", async () => {
    bareRepo();
    waive(["error-tracking"], deferred("2026-11-28"));
    const waived = await run(null);
    waive(["error-tracking"], deferred("2026-11-27"));
    const r = await run(waived.doc);
    expect(has(r, "error-tracking")).toEqual(present);
    expect(r.waivers).toEqual([]);
    expect(r.doc).not.toContain("## Waived checks");
    expect(r.materiallyChanged).toBe(true);
  });

  it("changing only the waiver list is a material change", async () => {
    bareRepo();
    waive(["error-tracking"]);
    const first = await run(null);
    waive(["error-tracking", "staged-canary"]);
    expect((await run(first.doc)).materiallyChanged).toBe(true);
  });

  it("fails the scan on an invalid suppressions file", async () => {
    bareRepo();
    put(FILE, "suppressions: [");
    await expect(run(null)).rejects.toThrow(/\.shipwright\/suppressions\.yml/);
  });

  it("fails the scan on an unknown check id", async () => {
    bareRepo();
    waive(["no-such-check"]);
    await expect(run(null)).rejects.toThrow(
      /\.shipwright\/suppressions\.yml: suppressions\[0\]: unknown environment check "no-such-check"/,
    );
  });
});
