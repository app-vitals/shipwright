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

const clock = { now: () => new Date("2026-11-28T03:00:00Z") };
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
    currentDoc,
    activeTasks: active,
  });

describe("environments-scan on fixture repos", () => {
  it("reports a missing preview environment for plan and error tracking for review", () => {
    bareRepo();
    const r = run(null);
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
    expect(r.materiallyChanged).toBe(true);
  });

  it("passes a fully equipped repo", () => {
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
    const r = run(renderEnvironmentsDoc([]));
    expect(r.findings).toEqual([]);
    expect(r.metrics.outcome).toBe("no_op");
  });

  it("opens no PR and queues no duplicate tasks on an unchanged repo", () => {
    bareRepo();
    const first = run(null);
    const active: ActiveTask[] = first.tasks.map((t) => ({
      id: t.id,
      status: t.status,
    }));
    const second = run(first.doc, active);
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
  it("queues the preview plan task as prd + hitl citing the preview pattern", () => {
    bareRepo();
    const t = run(null).tasks.find((x) =>
      x.id.startsWith("environments-preview-environment-"),
    );
    expect(t?.kind).toBe("prd");
    expect(t?.hitl).toBe(true);
    for (const ref of [
      "docs/preview-environment.md",
      "scripts/preview-env.ts",
      ".github/actions/preview-env",
      "preview/canary/",
      "throwaway cluster",
    ])
      expect(t?.description).toContain(ref);
  });

  it("does not add the preview pattern to other plan tasks", () => {
    bareRepo();
    const t = run(null).tasks.find((x) =>
      x.id.startsWith("environments-tracing-metrics-"),
    );
    expect(t?.kind).toBe("prd");
    expect(t?.description).not.toContain("preview-env");
  });
});

describe("environments waivers", () => {
  const waive = (checks: string[]) =>
    put(
      "docs/patrols/environments-waivers.json",
      JSON.stringify({
        waivers: checks.map((check) => ({ check, reason: "markdown-only repo" })),
      }),
    );

  it("does not create a waived finding, and creates it again once the waiver is removed", () => {
    bareRepo();
    waive(["preview-environment", "error-tracking"]);
    const waived = run(null);
    const ids = waived.tasks.map((t) => t.id);
    expect(ids.some((i) => i.startsWith("environments-preview-environment-"))).toBe(false);
    expect(ids.some((i) => i.startsWith("environments-error-tracking-"))).toBe(false);
    expect(ids.some((i) => i.startsWith("environments-lockfile-"))).toBe(true);
    expect(waived.findings.some((f) => f.id === "error-tracking")).toBe(false);
    expect(waived.doc).toContain("## Waived checks");
    expect(waived.doc).toContain("markdown-only repo");

    rmSync(join(root, "docs/patrols/environments-waivers.json"));
    const after = run(waived.doc);
    expect(after.materiallyChanged).toBe(true);
    expect(
      after.tasks.some((t) => t.id.startsWith("environments-error-tracking-")),
    ).toBe(true);
    expect(after.findings.length).toBe(waived.findings.length + 2);
  });

  it("changing only the waiver list is a material change", () => {
    bareRepo();
    waive(["error-tracking"]);
    const first = run(null);
    waive(["error-tracking", "staged-canary"]);
    expect(run(first.doc).materiallyChanged).toBe(true);
  });

  it("fails the scan on an invalid waiver file", () => {
    bareRepo();
    put("docs/patrols/environments-waivers.json", "{bad");
    expect(() => run(null)).toThrow(/environments-waivers\.json/);
  });
});
