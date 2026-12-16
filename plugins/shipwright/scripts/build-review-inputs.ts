#!/usr/bin/env bun
// Writes the review inputs (diff, changed-file list, CLAUDE.md bundle) to files
// so reviewers read them from disk instead of receiving the diff pasted into
// their prompt.
//
// The pure builder (buildReviewInputs) and the merge-base check
// (checkMergeBase) take injected sources; all git/filesystem IO lives in
// writeReviewInputs (injected writer) and the CLI at the bottom.
//
// CLI:
//   bun run scripts/build-review-inputs.ts '{"worktree":"/path","base":"main","pr":12,"metadataChangedFiles":2}'
// Writes under $WORKSPACE_ROOT/state/reviews/ (or "workspaceRoot" in the JSON):
//   pr_{pr}.diff, pr_{pr}_files.txt, pr_{pr}_claude_md.md
// and prints {"diffPath","filesPath","claudeMdPath","changedFileCount"} as JSON.
// Exits non-zero when the changed-file count is at least 2x the PR metadata
// count (wrong merge-base).

// ─── Types ────────────────────────────────────────────────────────────────────

export type ReviewSource = {
  /** Output of `git diff origin/{base}...HEAD`. */
  diff: string;
  /** Output of `git diff --name-only origin/{base}...HEAD`, one path per entry. */
  changedFiles: string[];
  /** Reads a repo-relative file; null when it does not exist. */
  readFile: (path: string) => string | null;
};

export type ReviewInputs = {
  diff: string;
  changedFiles: string[];
  claudeMdBundle: string;
};

export type ReviewInputPaths = {
  diffPath: string;
  filesPath: string;
  claudeMdPath: string;
  changedFileCount: number;
};

export type ReviewWriter = {
  mkdirp: (dir: string) => void;
  writeFile: (path: string, content: string) => void;
};

// ─── Pure logic ───────────────────────────────────────────────────────────────

/** Fails when the diff touches 2x+ the files the PR metadata reports. */
export function checkMergeBase(
  changedFileCount: number,
  metadataChangedFiles: number,
): void {
  if (changedFileCount >= 2 * metadataChangedFiles && changedFileCount > 0) {
    throw new Error(
      `wrong merge-base suspected: diff lists ${changedFileCount} changed files but PR metadata reports ${metadataChangedFiles} (>= 2x); run git fetch origin and re-check the base`,
    );
  }
}

const dirsOf = (path: string): string[] => {
  const parts = path.split("/").slice(0, -1);
  const dirs = [""];
  for (let i = 1; i <= parts.length; i++)
    dirs.push(parts.slice(0, i).join("/"));
  return dirs;
};

export function buildReviewInputs(src: ReviewSource): ReviewInputs {
  const dirs = new Set<string>([""]);
  for (const f of src.changedFiles) for (const d of dirsOf(f)) dirs.add(d);
  const blocks: string[] = [];
  for (const dir of [...dirs].sort()) {
    const path = dir === "" ? "CLAUDE.md" : `${dir}/CLAUDE.md`;
    const content = src.readFile(path);
    if (content !== null) {
      blocks.push(`## CLAUDE.md (${dir === "" ? "root" : dir})\n\n${content}`);
    }
  }
  return {
    diff: src.diff,
    changedFiles: src.changedFiles,
    claudeMdBundle: blocks.join("\n\n"),
  };
}

export function writeReviewInputs(
  inputs: ReviewInputs,
  pr: number,
  reviewsDir: string,
  writer: ReviewWriter,
): ReviewInputPaths {
  const diffPath = `${reviewsDir}/pr_${pr}.diff`;
  const filesPath = `${reviewsDir}/pr_${pr}_files.txt`;
  const claudeMdPath = `${reviewsDir}/pr_${pr}_claude_md.md`;
  writer.mkdirp(reviewsDir);
  writer.writeFile(diffPath, inputs.diff);
  writer.writeFile(filesPath, `${inputs.changedFiles.join("\n")}\n`);
  writer.writeFile(claudeMdPath, inputs.claudeMdBundle);
  return {
    diffPath,
    filesPath,
    claudeMdPath,
    changedFileCount: inputs.changedFiles.length,
  };
}

export type CliInput = {
  worktree: string;
  base: string;
  pr: number;
  metadataChangedFiles: number;
  workspaceRoot?: string;
};

export function parseCliInput(raw: string): CliInput {
  const p = JSON.parse(raw);
  if (
    typeof p?.worktree !== "string" ||
    typeof p.base !== "string" ||
    !Number.isInteger(p.pr) ||
    !Number.isInteger(p.metadataChangedFiles)
  ) {
    throw new Error(
      'Input needs string "worktree" and "base", integer "pr" and "metadataChangedFiles"',
    );
  }
  return p;
}

/** The input's workspaceRoot wins; else the env var; throws when neither is set. */
export function resolveWorkspaceRoot(
  input: Pick<CliInput, "workspaceRoot">,
  env: Record<string, string | undefined>,
): string {
  const root = input.workspaceRoot || env.WORKSPACE_ROOT;
  if (!root) {
    throw new Error(
      'WORKSPACE_ROOT is not set (pass "workspaceRoot" in the input JSON)',
    );
  }
  return root;
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

async function git(worktree: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", "-C", worktree, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if ((await proc.exited) !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${err.trim()}`);
  }
  return out;
}

if (import.meta.main) {
  const fs = await import("node:fs");
  const arg = process.argv[2];
  const input = parseCliInput(
    arg && arg.length > 0 ? arg : await Bun.stdin.text(),
  );
  const root = resolveWorkspaceRoot(input, process.env);
  const range = `origin/${input.base}...HEAD`;
  const changedFiles = (
    await git(input.worktree, ["diff", "--name-only", range])
  )
    .split("\n")
    .filter((l) => l.length > 0);
  try {
    checkMergeBase(changedFiles.length, input.metadataChangedFiles);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  const inputs = buildReviewInputs({
    diff: await git(input.worktree, ["diff", range]),
    changedFiles,
    readFile: (p) => {
      try {
        return fs.readFileSync(`${input.worktree}/${p}`, "utf8");
      } catch {
        return null;
      }
    },
  });
  const paths = writeReviewInputs(inputs, input.pr, `${root}/state/reviews`, {
    mkdirp: (d) => fs.mkdirSync(d, { recursive: true }),
    writeFile: (p, c) => fs.writeFileSync(p, c),
  });
  console.log(JSON.stringify(paths));
}
