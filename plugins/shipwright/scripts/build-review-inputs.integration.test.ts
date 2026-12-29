// The CLI against a real git repo: repo security facts and principle overrides
// come from the base branch, so a PR cannot hide its own problem.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const dirs: string[] = [];

const contract = (route: string, extra = "") => `version: 1
auth:
  model: bearer token
  public_routes:
    - path: ${route}
      reason: probe
${extra}`;

function git(dir: string, ...args: string[]) {
  const r = Bun.spawnSync(
    [
      "git",
      "-C",
      dir,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      ...args,
    ],
    { stderr: "pipe" },
  );
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
}
function commit(dir: string, files: Record<string, string>, message: string) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  git(dir, "add", ".");
  git(dir, "commit", "-qm", message);
}
/** A repo with `base` on origin/main and `head` on the checked-out PR branch. */
function repo(base: Record<string, string>, head: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "review-inputs-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  commit(dir, base, "base");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(dir, "checkout", "-qb", "feat/x");
  commit(dir, head, "head");
  return dir;
}
function runCli(dir: string, extra: Record<string, unknown> = {}) {
  const out = Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, "build-review-inputs.ts"),
      JSON.stringify({
        worktree: dir,
        workspaceRoot: dir,
        base: "main",
        pr: 7,
        metadataChangedFiles: 4,
        ...extra,
      }),
    ],
    { stderr: "pipe" },
  );
  return {
    exitCode: out.exitCode,
    stdout: out.stdout.toString(),
    stderr: out.stderr.toString(),
  };
}
/** The two base-branch files the CLI wrote. */
function baseFiles(dir: string, extra: Record<string, unknown> = {}) {
  const r = runCli(dir, extra);
  if (r.exitCode !== 0) throw new Error(r.stderr);
  const paths = JSON.parse(r.stdout);
  return {
    principles: readFileSync(paths.principlesPath, "utf8"),
    security: readFileSync(paths.securityContextPath, "utf8"),
  };
}
const SRC = { "src/x.ts": "export const x = 1;\n" };

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("build-review-inputs CLI: PR head overrides", () => {
  let files: ReturnType<typeof baseFiles>;
  beforeAll(() => {
    files = baseFiles(
      repo(
        {
          "SECURITY.md": "## Security model\nBase model.\n",
          ".shipwright/security.yml": contract("/status"),
        },
        {
          "SECURITY.md": "## Security model\nHead model.\n",
          ".shipwright/security.yml": contract(
            "/export",
            '  sweep_tests:\n    - "test/head-sweep.test.ts"\n',
          ),
          ".shipwright/principles.yml":
            "principles:\n  - id: authn_authz_boundary\n    disabled: head says so\n",
          "src/routes/export.ts": "export const x = 1;\n",
        },
      ),
    );
  });
  it("ignores a public route and sweep test only the PR head declares", () => {
    expect(files.security).toContain("path: /status");
    expect(files.security).not.toContain("/export");
    expect(files.security).not.toContain("head-sweep");
    expect(files.security).toContain("Base model.");
    expect(files.security).not.toContain("Head model.");
  });
  it("ignores a principle the PR head disables", () => {
    expect(files.principles).toContain("id: authn_authz_boundary");
    expect(files.principles).not.toContain("head says so");
  });
});

describe("build-review-inputs CLI: base branch files", () => {
  it("applies the base branch's .shipwright/principles.yml", () => {
    const { principles } = baseFiles(
      repo(
        {
          ".shipwright/principles.yml":
            "principles:\n  - id: secrets_in_logs\n    disabled: base says so\n",
        },
        SRC,
      ),
    );
    expect(principles).toContain("base says so");
    expect(principles).not.toMatch(/^ {2}- id: secrets_in_logs\n {4}domain:/m);
    expect(principles).toContain("id: authn_authz_boundary");
  });
  for (const legacyDir of [undefined, ".codex/shipwright"])
    it(`reads principles.md from ${legacyDir ?? "the default legacy directory"}`, () => {
      const { principles } = baseFiles(
        repo(
          {
            [`${legacyDir ?? ".claude/shipwright"}/principles.md`]:
              "### `only_one`\n\n**Domain:** security\n**Severity:** high\n\nText.\n",
          },
          SRC,
        ),
        { legacyDir },
      );
      expect(principles).toContain("id: only_one");
      expect(principles).not.toContain("id: authn_authz_boundary");
    });
  it("reads .github/SECURITY.md", () => {
    const { security } = baseFiles(
      repo({ ".github/SECURITY.md": "Kept under .github.\n" }, SRC),
    );
    expect(security).toContain("Kept under .github.");
  });
});

describe("build-review-inputs CLI: principlesDefault", () => {
  it("exits non-zero and names the path when it does not exist", () => {
    const r = runCli(repo({ "README.md": "x\n" }, SRC), {
      principlesDefault: "../../../codex/references/principles.yml",
    });
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("../../../codex/references/principles.yml");
  });
});
