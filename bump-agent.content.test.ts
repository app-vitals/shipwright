/**
 * Content guard for .github/workflows/bump-agent.yml (RCN-13.5), the standard
 * bump workflow (ADR 0003) the release conductor dispatches.
 *
 * Pins the input contract, the run name, and that the workflow reuses the
 * platform-release bump scripts instead of forking their logic. The bump logic
 * is unit-tested in scripts/platform-release-bump.unit.test.ts and the merge
 * gate in scripts/platform-bump-gate.unit.test.ts. This file also carries the
 * assertions of the removed legacy platform release workflow content test (bump
 * order, npm wait, lock retry, admin regen, docs snapshot, PR, self-merge
 * PLD-2.3, conflict rebuild PBP-1.2, PBF-1.1 guard, docs guard).
 *
 * Lives at the repo root (not under .github/) because `bun test` never walks
 * dot-directories.
 */
import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir);
const PATH = join(ROOT, ".github/workflows/bump-agent.yml");

type Step = {
  name?: string;
  uses?: string;
  id?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, string | boolean>;
};
type Workflow = {
  on: {
    repository_dispatch?: unknown;
    workflow_dispatch?: {
      inputs?: Record<
        string,
        { required?: boolean; type?: string; default?: unknown }
      >;
    };
  };
  "run-name"?: string;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  jobs: Record<
    string,
    {
      "timeout-minutes"?: number;
      env?: Record<string, string>;
      permissions?: Record<string, string>;
      steps: Step[];
    }
  >;
};

const text = readFileSync(PATH, "utf8");
const wf = Bun.YAML.parse(text) as Workflow;
const job = wf.jobs.bump;
const steps = job.steps;
const allRuns = steps.map((s) => s.run ?? "").join("\n");
/** GitHub expression text, built so this source holds no literal template-looking strings. */
const gha = (expr: string) => `$${"{{"} ${expr} }}`;

describe("bump-agent.yml inputs and run name", () => {
  const inputs = wf.on.workflow_dispatch?.inputs ?? {};

  it("is dispatch-only", () => {
    expect(wf.on.workflow_dispatch).toBeDefined();
    expect(wf.on.repository_dispatch).toBeUndefined();
  });

  it("requires a string version", () => {
    expect(inputs.version?.required).toBe(true);
    expect(inputs.version?.type).toBe("string");
  });

  it("has an optional string run_id", () => {
    expect(inputs.run_id?.required).toBe(false);
    expect(inputs.run_id?.type).toBe("string");
  });

  it("has an optional boolean dry_run defaulting to false", () => {
    expect(inputs.dry_run?.required).toBe(false);
    expect(inputs.dry_run?.type).toBe("boolean");
    expect(inputs.dry_run?.default).toBe(false);
  });

  it("records run_id in the run name, falling back to the plain name", () => {
    expect(wf["run-name"]).toBe(
      gha(
        "inputs.run_id && format('Bump Agent ({0})', inputs.run_id) || 'Bump Agent'",
      ),
    );
  });

  it("reads the version from the input via env", () => {
    expect(job.env?.VERSION).toBe(gha("inputs.version"));
  });
});

describe("bump-agent.yml reuses the platform-release scripts", () => {
  it("calls each script, which exist", () => {
    for (const [call, script] of [
      [
        'bun scripts/platform-release-bump.ts "$VERSION"',
        "scripts/platform-release-bump.ts",
      ],
      [
        'bun scripts/platform-docs-snapshot.ts "$VERSION" .platform-src',
        "scripts/platform-docs-snapshot.ts",
      ],
      [
        "bun scripts/platform-bump-branch-guard.ts",
        "scripts/platform-bump-branch-guard.ts",
      ],
      [
        'bash scripts/platform-bump-gate.sh "$PR_URL"',
        "scripts/platform-bump-gate.sh",
      ],
    ]) {
      expect(allRuns).toContain(call);
      expect(existsSync(join(ROOT, script))).toBe(true);
    }
  });

  it("uses the fixed bump branch and only the DISPATCH_TOKEN secret", () => {
    expect(job.env?.BRANCH).toBe("chore/platform-release");
    const secrets = new Set(text.match(/secrets\.[A-Z_]+/g) ?? []);
    // The defer job (RCR-5.5) adds the read-only task-store pair.
    expect([...secrets].sort()).toEqual([
      "secrets.DISPATCH_TOKEN",
      "secrets.TASK_STORE_TOKEN",
      "secrets.TASK_STORE_URL",
    ]);
    const bumpText = JSON.stringify(job);
    expect(bumpText).not.toContain("TASK_STORE");
  });

  it("shares the platform-release concurrency group and never cancels", () => {
    expect(wf.concurrency?.group).toBe("platform-release");
    expect(wf.concurrency?.["cancel-in-progress"]).toBe(false);
  });

  it("re-dispatches itself on a main conflict", () => {
    expect(allRuns).toContain("gh workflow run bump-agent.yml");
  });
});

describe("bump-agent.yml no-op and dry run", () => {
  const detect = steps.find((s) => s.id === "diff");

  it("succeeds without a PR when the pin is already at the version", () => {
    expect(detect?.run).toContain('echo "changed=false" >> "$GITHUB_OUTPUT"');
    expect(detect?.run).toContain("no PR needed");
    for (const name of ["Commit and push", "Open or update the bump PR"]) {
      expect(steps.find((s) => s.name === name)?.if).toBe(
        "steps.diff.outputs.changed == 'true'",
      );
    }
    expect(steps.find((s) => s.id === "merge")?.if).toBe(
      "steps.diff.outputs.changed == 'true'",
    );
  });

  it("a dry run stops before the push, via env", () => {
    expect(detect?.env?.DRY_RUN).toBe(gha("inputs.dry_run"));
    expect(detect?.run).toContain('[ "$DRY_RUN" = "true" ]');
    const run = detect?.run ?? "";
    const dry = run.slice(run.indexOf('[ "$DRY_RUN"'));
    expect(dry.indexOf("changed=false")).toBeLessThan(dry.indexOf("else"));
  });

  it("never interpolates a GitHub expression into a run script", () => {
    for (const s of steps) expect(s.run ?? "").not.toContain("${{");
  });
});

describe("bump-agent.yml safety", () => {
  it("pins every action to a full commit SHA with a version comment", () => {
    const uses = steps.map((s) => s.uses).filter((u): u is string => !!u);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    for (const line of text.split("\n").filter((l) => /\buses:/.test(l))) {
      expect(line).toMatch(/@[0-9a-f]{40} # v\d/);
    }
  });

  it("keeps workflow-level permissions read-only and widens only the job", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(job.permissions).toEqual({
      contents: "write",
      "pull-requests": "write",
    });
  });

  it("fails loudly without issue steps or the issues permission", () => {
    expect(job.permissions?.issues).toBeUndefined();
    expect(allRuns).not.toContain("gh issue");
    expect(steps.some((s) => s.if === "failure()")).toBe(false);
  });

  it("allows 120 minutes for the job (CI incl. Helm kind install, plus reruns)", () => {
    expect(job["timeout-minutes"]).toBe(120);
  });
});

describe("bump-agent.yml bump", () => {
  it("validates and re-pins through the bump script, then refreshes bun.lock", () => {
    const bump = allRuns.indexOf(
      'bun scripts/platform-release-bump.ts "$VERSION"',
    );
    expect(bump).toBeGreaterThanOrEqual(0);
    expect(allRuns.indexOf("bun install")).toBeGreaterThan(bump);
  });

  it("waits for every pinned package on npm before bun install, deriving the list from the bump script", () => {
    const idx = steps.findIndex((s) => /npm view/.test(s.run ?? ""));
    const lockIdx = steps.findIndex((s) => s.name === "Refresh bun.lock");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(idx).toBeLessThan(lockIdx);
    const wait = steps[idx];
    expect(wait.run).toContain("platform-release-bump.ts --list-packages");
    expect(wait.run).toContain("sleep 15");
    expect(wait.run).toMatch(/npm view "\$\{?pkg\}?@\$\{?VERSION\}?" version/);
    expect(wait.run).toContain("exit 1");
    // The version must also have a servable tarball, not just a registry listing.
    expect(wait.run).toMatch(
      /npm view "\$\{?pkg\}?@\$\{?VERSION\}?" dist\.tarball/,
    );
    expect(wait.run).toContain('curl -fsI "$tarball"');
    expect(wait.run).toContain("seq 1 40");
    expect(wait.run).not.toContain("${{");
  });

  it("retries bun install only on registry 404 / failed-to-resolve and names VERSION on exhaustion", () => {
    const run = steps.find((s) => s.name === "Refresh bun.lock")?.run ?? "";
    expect(run).toContain("max_attempts=5");
    expect(run).toContain("sleep 20");
    expect(run).toMatch(/grep -Eqi '404\|failed to resolve'/);
    expect(run.indexOf("non-registry error")).toBeLessThan(
      run.indexOf("sleep 20"),
    );
    expect(run).toContain("${VERSION}");
    expect(run).toContain("${last_error}");
    expect(run).not.toContain("${{");
  });

  it("commits only package.json files, bun.lock, the Dockerfile pin and the docs snapshot, on one fixed bump branch", () => {
    expect(allRuns).toContain("git add -A -- docs/platform");
    expect(allRuns).toContain("git add -u -- bun.lock '*package.json'");
    expect(allRuns).toContain("agent/Dockerfile");
    expect(allRuns).toContain('git push --force origin "$BRANCH"');
  });

  it("regenerates the admin spec and types after bun install and before detecting changes", () => {
    const regen = steps.findIndex(
      (s) =>
        /bun run generate:admin-spec/.test(s.run ?? "") &&
        /bun run generate:admin-types/.test(s.run ?? ""),
    );
    const lockIdx = steps.findIndex((s) => s.name === "Refresh bun.lock");
    const detectIdx = steps.findIndex((s) => s.name === "Detect changes");
    expect(regen).toBeGreaterThan(lockIdx);
    expect(regen).toBeLessThan(detectIdx);
    const run = steps[regen].run ?? "";
    expect(run.indexOf("generate:admin-spec")).toBeLessThan(
      run.indexOf("generate:admin-types"),
    );
  });

  it("stages the generated admin files and still rejects any other change", () => {
    const commit = steps.find((s) => /git commit/.test(s.run ?? ""))?.run ?? "";
    const add = commit.slice(commit.indexOf("git add -u"), commit.indexOf("#"));
    for (const f of [
      "admin/openapi.json",
      "admin/src/coding/openapi.coding.json",
      "admin/src/coding/admin-types.ts",
    ]) {
      expect(add).toContain(f);
    }
    expect(commit.indexOf("git add -u")).toBeLessThan(
      commit.indexOf("unexpected changes"),
    );
    expect(commit).toContain("grep -v '^[MADR] '");
    expect(commit).toContain("admin-types.ts");
  });

  it("snapshots the platform docs from the release tag before committing", () => {
    const checkout = steps.find(
      (s) => s.with?.repository === "app-vitals/agent",
    );
    expect(checkout?.with?.ref).toBe(`refs/tags/v${gha("env.VERSION")}`);
    expect(checkout?.with?.token).toBe(gha("secrets.DISPATCH_TOKEN"));
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    const snap = allRuns.indexOf(
      'bun scripts/platform-docs-snapshot.ts "$VERSION" .platform-src',
    );
    expect(snap).toBeGreaterThan(allRuns.indexOf("platform-release-bump.ts"));
    expect(snap).toBeLessThan(allRuns.indexOf("git commit"));
  });

  it("opens or updates the PR with a pr-title-lint-clean title", () => {
    expect(allRuns).toContain(
      `TITLE="chore(deps): bump @app-vitals/agent-* to ${["$", "{", "VERSION", "}"].join("")}"`,
    );
    expect("chore(deps): bump @app-vitals/agent-* to 0.2.0").toMatch(
      /^(feat|fix|chore|docs|refactor|test|ci|perf|build)(\([\w-]+\))?: \S/,
    );
    expect(allRuns).toContain('gh pr list --head "$BRANCH" --state open');
    expect(allRuns).toContain('gh pr edit "$PR_URL"');
    expect(allRuns).toContain("gh pr create");
    expect(allRuns).not.toContain("platform-cutover");
  });

  it("uses DISPATCH_TOKEN for the push and the PR so the PR's CI runs", () => {
    const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.token).toBe(gha("secrets.DISPATCH_TOKEN"));
    const pr = steps.find((s) => s.run?.includes("gh pr create"));
    expect(pr?.env?.GH_TOKEN).toBe(gha("secrets.DISPATCH_TOKEN"));
  });
});

describe("bump-agent.yml self-merge (PLD-2.3)", () => {
  const prIdx = steps.findIndex((s) => s.run?.includes("gh pr create"));
  const mergeIdx = steps.findIndex(
    (s) => s.name === "Wait for checks and merge",
  );
  const merge = steps[mergeIdx];

  it("gives the PR step id pr and writes pr_url to GITHUB_OUTPUT", () => {
    expect(steps[prIdx].id).toBe("pr");
    expect(steps[prIdx].run).toContain(
      'echo "pr_url=$' + '{PR_URL}" >> "$GITHUB_OUTPUT"',
    );
    // Both the update and the create branch write the output.
    expect(steps[prIdx].run?.split("pr_url=").length).toBe(3);
  });

  it("has a merge step gated on the diff, taking the PR URL and token via env", () => {
    expect(mergeIdx).toBeGreaterThan(-1);
    expect(merge.if).toBe("steps.diff.outputs.changed == 'true'");
    expect(merge.env?.PR_URL).toBe(gha("steps.pr.outputs.pr_url"));
    expect(merge.env?.GH_TOKEN).toBe(gha("secrets.DISPATCH_TOKEN"));
  });

  it("delegates the gate to scripts/platform-bump-gate.sh with the PR url, not an inline loop", () => {
    expect(merge.run).toContain('bash scripts/platform-bump-gate.sh "$PR_URL"');
    expect(merge.run).not.toContain("gh pr merge");
    expect(merge.run).not.toContain("gh run list");
    expect(existsSync(join(ROOT, "scripts/platform-bump-gate.sh"))).toBe(true);
    expect(merge.run).not.toContain("${{");
  });

  it("gates the merge on every required check being green (AXG-1.2)", () => {
    // #4639: after `gh run rerun --failed` the CI checks dropped out of the
    // rollup and the gate admin-merged a red lint / typecheck / test. The
    // merge command must sit after a full re-read of the required set, and
    // the admin merge may not run in any other step.
    const gate = readFileSync(
      join(ROOT, "scripts/platform-bump-gate.sh"),
      "utf8",
    );
    const verify = gate.indexOf("required_checks_all_green");
    const callSite = gate.indexOf('required_checks_all_green "$CHECKS_JSON"');
    const mergeCmd = gate.indexOf("gh pr merge");
    expect(verify).toBeGreaterThanOrEqual(0);
    expect(callSite).toBeGreaterThan(verify);
    expect(mergeCmd).toBeGreaterThan(callSite);
    expect(gate).toContain("not merging");
    expect(allRuns).not.toContain("--admin");
  });

  it("runs after the PR step and is the last step", () => {
    expect(mergeIdx).toBeGreaterThan(prIdx);
    expect(mergeIdx).toBe(steps.length - 1);
  });
});

describe("bump-agent.yml conflict rebuild (PBP-1.2)", () => {
  const merge = steps.find((s) => s.name === "Wait for checks and merge");
  const run = merge?.run ?? "";

  it("has an optional attempt input defaulting to 1", () => {
    const input = wf.on.workflow_dispatch?.inputs?.attempt;
    expect(input?.required).toBe(false);
    expect(input?.type).toBe("string");
    expect(String(input?.default)).toBe("1");
  });

  it("reads attempt via env, defaulting to 1", () => {
    expect(merge?.env?.ATTEMPT).toBe(gha("inputs.attempt || '1'"));
    expect(job.env?.VERSION).toBeTruthy();
  });

  it("polls mergeable until it leaves UNKNOWN, before waiting on checks", () => {
    const poll = run.indexOf("gh pr view");
    expect(poll).toBeGreaterThanOrEqual(0);
    expect(run).toContain("--json mergeable");
    expect(run).toContain("UNKNOWN");
    expect(poll).toBeLessThan(run.indexOf("platform-bump-gate.sh"));
  });

  it("logs a distinct ::error:: naming the conflict with main", () => {
    expect(run).toContain("CONFLICTING");
    expect(run).toMatch(/::error::[^\n]*conflict[^\n]*main/i);
  });

  it("re-dispatches once via workflow_dispatch with attempt+1, capped at 2", () => {
    expect(run).toContain("gh workflow run bump-agent.yml");
    expect(run).toContain('-f version="$VERSION"');
    expect(run).toMatch(/-f attempt="\$\{?NEXT_ATTEMPT\}?"/);
    expect(run).toMatch(/MAX_REBUILD_ATTEMPTS=2/);
    expect(run).toMatch(
      /ATTEMPT" -lt "\$MAX_REBUILD_ATTEMPTS"|ATTEMPT" -ge "\$MAX_REBUILD_ATTEMPTS"/,
    );
  });

  it("exits 0 with a ::warning:: after re-dispatching, and fails loudly on the second conflict", () => {
    const afterDispatch = run.slice(run.indexOf("gh workflow run"));
    expect(afterDispatch).toMatch(/::warning::[^\n]*[Rr]egenerat/);
    expect(afterDispatch.indexOf("exit 0")).toBeGreaterThan(-1);
    expect(run).toMatch(/::error::[^\n]*still conflicts[^\n]*attempt/i);
  });

  it("hands off to the gate script after the conflict check and never interpolates expressions", () => {
    expect(run.indexOf("platform-bump-gate.sh")).toBeGreaterThan(
      run.indexOf("CONFLICTING"),
    );
    expect(run).not.toContain("${{");
  });

  it("gives the merge step id merge and the gate script writes merged=true on success", () => {
    expect(merge?.id).toBe("merge");
    const script = readFileSync(
      join(ROOT, "scripts/platform-bump-gate.sh"),
      "utf8",
    );
    const mergedOutputIdx = script.indexOf('echo "merged=true"');
    const prUrl = ["$", "{", "PR_URL", "}"].join("");
    const mergedPrintIdx = script.indexOf(`Merged ${prUrl}`);
    const exitAfterMergeIdx = script.indexOf("exit 0", mergedOutputIdx);
    expect(mergedOutputIdx).toBeGreaterThan(-1);
    expect(mergedPrintIdx).toBeGreaterThan(-1);
    expect(mergedOutputIdx).toBeGreaterThan(mergedPrintIdx);
    expect(exitAfterMergeIdx).toBeGreaterThan(mergedOutputIdx);
  });

  it("documents the rebuild behaviour in the header", () => {
    const header = text.slice(0, text.indexOf("\non:"));
    expect(header).toMatch(/CONFLICTING/);
    expect(header).toMatch(/attempt/);
  });
});

describe("PBF-1.1 guard open-PR semantics", () => {
  const gateSh = readFileSync(
    join(ROOT, "scripts/platform-bump-gate.sh"),
    "utf8",
  );
  it("bump-agent passes the open PR url to the branch guard", () => {
    expect(allRuns).toContain(
      'platform-bump-branch-guard.ts origin/main "origin/$BRANCH" "$PR_URL"',
    );
  });
  it("gate squash-merge deletes the branch", () => {
    expect(gateSh).toContain(
      'gh pr merge "$PR_URL" --squash --admin --delete-branch',
    );
  });
});

describe("platform-docs-guard.yml", () => {
  const guard = readFileSync(
    join(ROOT, ".github/workflows/platform-docs-guard.yml"),
    "utf8",
  );

  it("runs the guard on PRs with the head branch passed via env, not interpolated", () => {
    expect(guard).toContain("pull_request:");
    expect(guard).toContain(
      'bun scripts/platform-docs-guard.ts "$RUNNER_TEMP/changed.txt" "$HEAD_REF"',
    );
    const run = (Bun.YAML.parse(guard) as Workflow).jobs["docs-guard"].steps
      .map((s) => s.run ?? "")
      .join("\n");
    expect(run).not.toContain("${{");
  });
});

describe("bump-agent.yml defers while a task owns the bump branch (RCR-5.5)", () => {
  const defer = wf.jobs.defer as unknown as {
    steps: Step[];
    permissions?: Record<string, string>;
    env?: Record<string, string>;
    outputs?: Record<string, string>;
  };
  const deferRuns = defer.steps.map((s) => s.run ?? "").join("\n");

  it("runs the lookup script before the bump job, on the same branch", () => {
    expect(defer.env?.BRANCH).toBe("chore/platform-release");
    expect(deferRuns).toContain(
      'bun scripts/platform-bump-defer.ts "$REPO" "$BRANCH" "$VERSION"',
    );
    expect(existsSync(join(ROOT, "scripts/platform-bump-defer.ts"))).toBe(true);
    expect((job as unknown as { needs?: string }).needs).toBe("defer");
    expect((job as unknown as { if?: string }).if).toBe(
      "needs.defer.outputs.deferred != 'true'",
    );
    expect(defer.outputs?.deferred).toBe(gha("steps.check.outputs.deferred"));
  });

  it("passes the bump version to the lookup, so a major is never waved through", () => {
    // An empty $VERSION would make every major look like a non-major and
    // bump over a blocked adoption task.
    const check = defer.steps.find((s) => s.id === "check");
    expect(check?.env?.VERSION).toBe(gha("inputs.version"));
  });

  it("fails closed: the script exit code is not hidden behind a pipe", () => {
    const check = defer.steps.find((s) => s.id === "check");
    expect(check?.run).not.toMatch(/defer\.ts[^\n]*\|/);
    expect(check?.run).toContain('> "$RUNNER_TEMP/defer.out"');
  });

  it("reports the deferral with the artifact the conductor reads", () => {
    const marker = defer.steps.find((s) =>
      s.run?.includes("DEFERRAL_ARTIFACT"),
    );
    expect(marker?.run).toContain(
      ["bump-deferred-", "TASK_ID"].join("$" + "{") + "}",
    );
    const upload = defer.steps.find((s) =>
      s.uses?.startsWith("actions/upload-artifact@"),
    );
    expect(upload?.if).toBe("steps.check.outputs.deferred == 'true'");
    expect(upload?.with?.name).toBe(gha("env.DEFERRAL_ARTIFACT"));
  });

  it("is read-only and never pushes", () => {
    expect(defer.permissions).toEqual({ contents: "read" });
    expect(deferRuns).not.toMatch(/git push|gh pr/);
  });

  it("a dry run skips the lookup", () => {
    const check = defer.steps.find((s) => s.id === "check");
    expect(check?.run).toContain('[ "$DRY_RUN" = "true" ]');
  });

  it("keeps the non-bot-commit guard in the bump job", () => {
    expect(allRuns).toContain("platform-bump-branch-guard.ts");
  });
});

describe("bump-agent.yml waits for the platform images (release-image-guards 1.2)", () => {
  const IMAGES = [
    "ghcr.io/app-vitals/agent",
    "ghcr.io/app-vitals/agent-admin",
    "ghcr.io/app-vitals/agent-chat",
  ];
  const idx = steps.findIndex((s) => /docker manifest inspect/.test(s.run ?? ""));
  const wait = steps[idx];
  const run = wait?.run ?? "";

  it("is a single step placed right after the npm wait and before the lock refresh, commit and push", () => {
    const npmIdx = steps.findIndex((s) => /npm view/.test(s.run ?? ""));
    const lockIdx = steps.findIndex((s) => s.name === "Refresh bun.lock");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(idx).toBe(npmIdx + 1);
    expect(idx).toBeLessThan(lockIdx);
    expect(steps.filter((s) => /docker manifest inspect/.test(s.run ?? "")).length).toBe(1);
    expect(allRuns.indexOf("git push")).toBeGreaterThan(
      allRuns.indexOf("docker manifest inspect"),
    );
  });

  it("is not gated on steps.diff, so dry runs and already-pinned runs still check the images", () => {
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(wait?.if).toBeUndefined();
  });

  it("checks all three platform images at the requested version", () => {
    for (const image of IMAGES) {
      expect(run).toContain(image);
    }
    expect(run).toContain('"${image}:${VERSION}"');
    expect(run).toContain(`pending="${IMAGES.join(" ")}"`);
  });

  it("shares one budget of 40 attempts x 15s across all three images", () => {
    expect(run.match(/seq 1 40/g)?.length).toBe(1);
    expect(run).toContain("sleep 15");
    expect(run.match(/for _ in/g)?.length).toBe(1);
  });

  it("treats a failing manifest inspect as not-yet-published inside an if, so bash -e does not abort", () => {
    expect(run).toMatch(/if ! docker manifest inspect "\$\{image\}:\$\{VERSION\}"/);
  });

  it("fails with an error naming each missing image and the version, after the time limit", () => {
    expect(run).toMatch(/ERROR:[^\n]*\$\{image\}:\$\{VERSION\}[^\n]*10 minutes/);
    expect(run.indexOf("exit 1")).toBeGreaterThan(run.indexOf("ERROR:"));
  });

  it("reads the version via env only, needs no secret and no docker login", () => {
    expect(run).not.toContain("${{");
    expect(run).not.toContain("docker login");
    expect(wait?.env).toBeUndefined();
    expect(job.permissions).toEqual({
      contents: "write",
      "pull-requests": "write",
    });
  });

  // Runs the real `run` script the way Actions does (bash -e), with fake
  // `docker` and `sleep` on PATH that log every call. The fake docker fails the
  // first `missingTimes` checks of `missingImage`, then finds it.
  const runWait = (missingImage = "", missingTimes = Number.MAX_SAFE_INTEGER) => {
    const bin = mkdtempSync(join(tmpdir(), "bump-agent-wait-"));
    try {
      const fakes = {
        docker: [
          'echo "$3" >> "${0%/*}/docker.log"',
          '[ "$3" = "${MISSING_IMAGE}:1.2.3" ] || exit 0',
          '[ "$(grep -cxF "$3" "${0%/*}/docker.log")" -gt "$MISSING_TIMES" ]',
        ].join("\n"),
        sleep: 'echo "$1" >> "${0%/*}/sleep.log"',
      };
      for (const [name, body] of Object.entries(fakes)) {
        writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
        chmodSync(join(bin, name), 0o755);
      }
      const proc = Bun.spawnSync(["bash", "-e", "-c", run], {
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          VERSION: "1.2.3",
          MISSING_IMAGE: missingImage,
          MISSING_TIMES: String(missingTimes),
        },
      });
      const calls = (name: string): string[] => {
        const log = join(bin, `${name}.log`);
        return existsSync(log)
          ? readFileSync(log, "utf8").trim().split("\n")
          : [];
      };
      return {
        exitCode: proc.exitCode,
        stdout: proc.stdout.toString(),
        stderr: proc.stderr.toString(),
        inspected: calls("docker"),
        sleeps: calls("sleep"),
      };
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  };

  it("exits 0 without sleeping when all images are present", () => {
    const result = runWait();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Found all platform images at 1.2.3");
    expect(result.inspected).toEqual(IMAGES.map((image) => `${image}:1.2.3`));
    expect(result.sleeps).toEqual([]);
  });

  it("retries only the missing image until it is published", () => {
    const late = "ghcr.io/app-vitals/agent-chat";
    const result = runWait(late, 2);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Found all platform images at 1.2.3");
    expect(result.sleeps).toEqual(["15", "15"]);
    expect(result.inspected).toEqual(
      [...IMAGES, late, late].map((image) => `${image}:1.2.3`),
    );
  });

  it.each(IMAGES)(
    "exits 1 after 40 attempts and names only %s when it stays missing",
    (missing) => {
      const result = runWait(missing);
      expect(result.exitCode).toBe(1);
      expect(result.sleeps).toEqual(Array(40).fill("15"));
      expect(
        result.inspected.filter((ref) => ref === `${missing}:1.2.3`).length,
      ).toBe(40);
      expect(result.stderr.trim()).toBe(
        `ERROR: ${missing}:1.2.3 not available on ghcr.io after ~10 minutes`,
      );
    },
  );

  it("the header documents the image wait", () => {
    const header = text.slice(0, text.indexOf("\non:"));
    expect(header).toMatch(/ghcr\.io\/app-vitals\/agent/);
    expect(header).toMatch(/platform images/);
  });
});
