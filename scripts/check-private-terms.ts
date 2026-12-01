/**
 * scripts/check-private-terms.ts
 *
 * Fails when a term from a private list appears in tracked files (including
 * planning/), PR commit messages, the branch name, or the PR title/body.
 *
 * The list comes ONLY from the PRIVATE_TERMS env var (one term per line,
 * matched case-insensitively). With no list (e.g. fork PRs, which get no
 * secrets) the check reports that it was skipped and passes.
 *
 * The output is visible in public CI logs, so it never prints a term or any
 * matching text: only locations (file:line, commit, PR field). Paths, branches
 * and shas that themselves contain a term are replaced by placeholders, every
 * line is sanitised before it is written, and all errors are reduced to a
 * generic message. The first output lines are ::add-mask:: commands (the one
 * permitted place a term appears) so GitHub also masks the terms elsewhere.
 *
 * Env: PRIVATE_TERMS, PR_TITLE, PR_BODY, PR_HEAD_REF, PR_BASE_SHA, PR_HEAD_SHA
 *
 * Exit codes: 0 pass or skipped; 1 match found or internal error.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export interface Commit {
  sha: string;
  message: string;
}

export interface Deps {
  cwd: string;
  write: (line: string) => void;
  listFiles: (cwd: string) => string[];
  readFile: (cwd: string, path: string) => string;
  listCommits: (cwd: string, base: string, head: string) => Commit[];
}

export function parseTerms(raw: string | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of (raw ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out;
}

function hasTerm(text: string, terms: string[]): boolean {
  const lower = text.toLowerCase();
  return terms.some((t) => lower.includes(t.toLowerCase()));
}

export function findLines(text: string, terms: string[]): number[] {
  const hits: number[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (hasTerm(line, terms)) hits.push(i + 1);
  });
  return hits;
}

export function redactIfMatch(label: string, terms: string[], placeholder: string): string {
  return hasTerm(label, terms) ? placeholder : label;
}

export function sanitizeLine(line: string, terms: string[]): string {
  return hasTerm(line, terms) ? "<redacted output line>" : line;
}

function escapeCommand(v: string): string {
  return v.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

export function maskCommands(terms: string[]): string[] {
  const values = new Set<string>();
  for (const t of terms) {
    values.add(t);
    values.add(t.toLowerCase());
    values.add(t.toUpperCase());
    values.add(t.charAt(0).toUpperCase() + t.slice(1).toLowerCase());
  }
  return [...values].map((v) => `::add-mask::${escapeCommand(v)}`);
}

function isBinary(content: string): boolean {
  return content.slice(0, 8000).includes("\0");
}

const defaultDeps: Deps = {
  cwd: process.cwd(),
  write: (line) => process.stdout.write(`${line}\n`),
  listFiles: (cwd) =>
    execFileSync("git", ["ls-files", "-z"], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
    })
      .toString("utf8")
      .split("\0")
      .filter(Boolean),
  readFile: (cwd, path) => readFileSync(`${cwd}/${path}`, "utf8"),
  listCommits: (cwd, base, head) =>
    execFileSync("git", ["log", "--format=%H%x00%B%x00%x01", `${base}..${head}`], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
    })
      .toString("utf8")
      .split("\x01")
      .map((rec) => rec.replace(/^\n/, ""))
      .filter((rec) => rec.includes("\0"))
      .map((rec) => {
        const [sha = "", message = ""] = rec.split("\0");
        return { sha, message };
      }),
};

export function run(env: Record<string, string | undefined>, overrides: Partial<Deps> = {}): number {
  const deps = { ...defaultDeps, ...overrides };
  const terms = parseTerms(env.PRIVATE_TERMS);
  if (terms.length === 0) {
    deps.write("private-terms check skipped: no PRIVATE_TERMS list available (e.g. a fork PR); passing.");
    return 0;
  }
  // Masks first, unfiltered: the only place a term is allowed to appear.
  for (const cmd of maskCommands(terms)) deps.write(cmd);
  const out = (line: string) => deps.write(sanitizeLine(line, terms));

  try {
    const findings: string[] = [];

    for (const path of deps.listFiles(deps.cwd)) {
      // Check the path first so binary/unreadable entries cannot hide a term in it.
      const shown = redactIfMatch(path, terms, "<redacted path>");
      const pathHit = shown !== path;
      let lines: number[] = [];
      try {
        const content = deps.readFile(deps.cwd, path);
        if (!isBinary(content)) lines = findLines(content, terms);
      } catch {
        // unreadable entry (submodule, dangling symlink): path check only
      }
      if (pathHit && lines.length === 0) findings.push(`file ${shown}: path contains a listed term`);
      for (const n of lines) findings.push(`file ${shown}:${n}`);
    }

    const base = env.PR_BASE_SHA;
    const head = env.PR_HEAD_SHA;
    if (base && head) {
      for (const c of deps.listCommits(deps.cwd, base, head)) {
        if (hasTerm(c.message, terms) || hasTerm(c.sha, terms)) {
          findings.push(`commit ${redactIfMatch(c.sha, terms, "<redacted sha>")}: message contains a listed term`);
        }
      }
    }

    if (env.PR_HEAD_REF && hasTerm(env.PR_HEAD_REF, terms)) {
      findings.push("branch name <redacted branch>: contains a listed term");
    }
    if (env.PR_TITLE && hasTerm(env.PR_TITLE, terms)) findings.push("PR title: contains a listed term");
    if (env.PR_BODY) {
      for (const n of findLines(env.PR_BODY, terms)) findings.push(`PR body line ${n}`);
    }

    if (findings.length === 0) {
      out("private-terms check passed: no listed terms found.");
      return 0;
    }
    out(`private-terms check FAILED: ${findings.length} location(s) contain a listed term (text withheld):`);
    for (const f of findings) out(`  ${f}`);
    return 1;
  } catch {
    out("private-terms check failed: internal error (details withheld to avoid leaking input).");
    return 1;
  }
}

if (import.meta.main) {
  let code = 1;
  try {
    code = run(process.env);
  } catch {
    process.stdout.write("private-terms check failed: internal error (details withheld).\n");
  }
  process.exit(code);
}
