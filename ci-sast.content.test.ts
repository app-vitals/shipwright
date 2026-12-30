/**
 * Content guard for the Semgrep steps in .github/workflows/ci.yml. They live in
 * the `secret-scan` job because it has no path gate and is in the required `CI`
 * gate's needs (asserted by ci-gate.content.test.ts).
 *
 * Lives at the repo root because `bun test` never walks dot-directories.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { detectSastInCi } from "./plugins/shipwright/scripts/sast-detect";

type Step = {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
  "continue-on-error"?: boolean;
};
type Job = { env: Record<string, string>; steps: Step[] };

const read = (p: string) => readFileSync(join(import.meta.dir, p), "utf8");
const raw = read(".github/workflows/ci.yml");
const job = (Bun.YAML.parse(raw) as { jobs: Record<string, Job> }).jobs[
  "secret-scan"
];
const step = (name: string) => {
  const found = job.steps.find((s) => s.name === name);
  if (!found) throw new Error(`no step named ${name}`);
  return found;
};

describe("ci.yml Semgrep steps", () => {
  it("satisfy the shared SAST-in-CI detector", () => {
    expect(detectSastInCi(raw)).toBe(true);
  });

  it("install an exact Semgrep version", () => {
    expect(job.env.SEMGREP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(step("Install Semgrep").run).toContain(
      'pipx install "semgrep==${SEMGREP_VERSION}"',
    );
  });

  it("use the public default ruleset with metrics off and no severity filter", () => {
    for (const name of ["Semgrep full scan", "Semgrep PR gate"]) {
      const run = step(name).run ?? "";
      expect(run).toContain("--config p/default");
      expect(run).toContain("--metrics=off");
      // --severity ERROR would silently drop HIGH and CRITICAL rules.
      expect(run).not.toContain("--severity");
    }
  });

  it("write SARIF from a full scan that does not fail on findings", () => {
    const run = step("Semgrep full scan").run ?? "";
    expect(run).toContain("--sarif-output=");
    expect(run).not.toContain("--error");
    expect(run).not.toContain("--baseline-commit");
  });

  it("upload the SARIF as a named artifact even after a failure", () => {
    const upload = step("Upload Semgrep SARIF");
    expect(upload.if).toBe("always()");
    expect(upload.with?.name).toBe("semgrep-sarif");
    expect(upload.with?.path).toContain("semgrep.sarif");
  });

  it("gate pull requests on the findings added since the merge base", () => {
    const gate = step("Semgrep PR gate");
    expect(gate.if).toBe("github.event_name == 'pull_request'");
    expect(gate.env).toEqual({
      PR_BASE_SHA: "${{ github.event.pull_request.base.sha }}",
      PR_HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
    });
    expect(gate.run).toContain('git merge-base "$PR_BASE_SHA" "$PR_HEAD_SHA"');
    // The scanned tree is the PR head, not the merge commit, so changes that
    // landed on the base since the branch point are not blamed on the PR.
    expect(gate.run).toContain("git worktree add");
    expect(gate.run).toContain('--baseline-commit="$merge_base"');
    expect(gate.run).toContain("scripts/semgrep-gate.ts");
  });

  it("check ignore comments", () => {
    expect(step("Check Semgrep ignore comments").run).toBe(
      "bun scripts/check-nosemgrep.ts",
    );
  });

  it("do not swallow failures", () => {
    for (const s of job.steps) {
      expect(s["continue-on-error"]).toBeUndefined();
      expect(s.run ?? "").not.toMatch(/\|\|\s*true/);
    }
  });
});

describe("renovate.json Semgrep version manager", () => {
  const managers = (
    JSON.parse(read("renovate.json")) as {
      customManagers: {
        customType: string;
        managerFilePatterns: string[];
        matchStrings: string[];
      }[];
    }
  ).customManagers;

  it("matches the pinned version in ci.yml against PyPI", () => {
    const matches = managers
      .filter((m) => m.customType === "regex")
      .flatMap((m) => m.matchStrings)
      .map((s) => new RegExp(s).exec(raw)?.groups)
      .filter((g) => g?.depName === "semgrep");
    expect(matches).toEqual([
      {
        currentValue: job.env.SEMGREP_VERSION,
        datasource: "pypi",
        depName: "semgrep",
      },
    ]);
  });
});
