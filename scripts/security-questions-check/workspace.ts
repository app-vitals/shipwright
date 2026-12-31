/**
 * scripts/security-questions-check/workspace.ts
 *
 * Turns examples/ into a throwaway git repo. The examples are stored with a
 * `.txt` suffix (and `dot-` for a leading dot) so that no scan, linter or
 * compiler of this repo reads them as source.
 */

import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ReviewPaths, reviewRequest } from "./requests.ts";

const EXAMPLES_DIR = join(import.meta.dir, "examples");
export const PLUGIN_ROOT = join(
  import.meta.dir,
  "..",
  "..",
  "plugins",
  "shipwright",
);

/** `dot-shipwright/security.yml.txt` -> `.shipwright/security.yml`. */
export const repoPath = (stored: string) =>
  stored.replace(/\.txt$/, "").replace(/^dot-/, ".");

function run(cmd: string[], cwd: string): string {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0)
    throw new Error(`${cmd.join(" ")} failed: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

function copyLayer(layer: string, repo: string): void {
  const from = join(EXAMPLES_DIR, layer);
  for (const file of readdirSync(from, { recursive: true }).map(String)) {
    if (!file.endsWith(".txt")) continue;
    const to = join(repo, repoPath(file));
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(from, file), to);
  }
}

export interface Workspace {
  root: string;
  repo: string;
  headSha: string;
}

/** A repo whose `origin/main` holds `base/` and whose head adds the layers. */
export function createWorkspace(layers: string[]): Workspace {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "example-shop-")));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    run(
      [
        "git",
        "-c",
        "user.name=example-dev",
        "-c",
        "user.email=dev@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      repo,
    );
  const commit = (message: string) => {
    git("add", "--all");
    git("commit", "--quiet", "-m", message);
  };
  git("init", "--quiet", "-b", "main");
  copyLayer("base", repo);
  commit("chore: start the shop service");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "--quiet", "-b", "feat/shop-routes");
  for (const layer of layers) copyLayer(layer, repo);
  commit("feat: add the shop routes and the carrier session");
  return { root, repo, headSha: git("rev-parse", "HEAD") };
}

/** Runs the review skill's own input script on the workspace. */
export function buildReviewRequest(name: string, ws: Workspace) {
  const changed = run(
    ["git", "diff", "--name-only", "origin/main...HEAD"],
    ws.repo,
  ).split("\n").length;
  const out = run(
    [
      "bun",
      join(PLUGIN_ROOT, "scripts", "build-review-inputs.ts"),
      JSON.stringify({
        worktree: ws.repo,
        workspaceRoot: ws.root,
        base: "main",
        pr: 1,
        metadataChangedFiles: changed,
        principlesDefault: join(PLUGIN_ROOT, "references", "principles.yml"),
        legacyDir: ".claude/shipwright",
      }),
    ],
    ws.repo,
  );
  const paths = JSON.parse(out) as ReviewPaths;
  return reviewRequest(name, ws.repo, ws.headSha, {
    diffPath: paths.diffPath,
    filesPath: paths.filesPath,
    claudeMdPath: paths.claudeMdPath,
    principlesPath: paths.principlesPath,
    securityContextPath: paths.securityContextPath,
  });
}
