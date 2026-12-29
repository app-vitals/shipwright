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

let dir: string;
let paths: Record<string, string>;

const contract = (route: string, extra = "") => `version: 1
auth:
  model: bearer token
  public_routes:
    - path: ${route}
      reason: probe
${extra}`;

function git(...args: string[]) {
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
function write(files: Record<string, string>) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "review-inputs-"));
  git("init", "-q", "-b", "main");
  write({
    "SECURITY.md": "## Security model\nBase model.\n",
    ".shipwright/security.yml": contract("/status"),
  });
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-qb", "feat/x");
  write({
    "SECURITY.md": "## Security model\nHead model.\n",
    ".shipwright/security.yml": contract(
      "/export",
      '  sweep_tests:\n    - "test/head-sweep.test.ts"\n',
    ),
    ".shipwright/principles.yml":
      "principles:\n  - id: authn_authz_boundary\n    disabled: head says so\n",
    "src/routes/export.ts": "export const x = 1;\n",
  });
  git("add", ".");
  git("commit", "-qm", "head");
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
      }),
    ],
    { stderr: "pipe" },
  );
  if (out.exitCode !== 0) throw new Error(out.stderr.toString());
  paths = JSON.parse(out.stdout.toString());
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("build-review-inputs CLI", () => {
  it("ignores a public route and sweep test only the PR head declares", () => {
    const text = readFileSync(paths.securityContextPath, "utf8");
    expect(text).toContain("path: /status");
    expect(text).not.toContain("/export");
    expect(text).not.toContain("head-sweep");
    expect(text).toContain("Base model.");
    expect(text).not.toContain("Head model.");
  });
  it("ignores a principle the PR head disables", () => {
    const text = readFileSync(paths.principlesPath, "utf8");
    expect(text).toContain("id: authn_authz_boundary");
    expect(text).not.toContain("head says so");
  });
});
