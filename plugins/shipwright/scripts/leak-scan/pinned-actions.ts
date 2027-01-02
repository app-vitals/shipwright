/**
 * Whether a hex value is a commit id that a `uses: owner/repo[/path]@<id>` line
 * pins in a workflow or composite action file of one of the given repos. Only
 * the files on disk are read, not history, and anything that goes wrong (no
 * git, no repo, an unreadable or invalid file) is a no.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as yaml from "js-yaml";
import { gitEnv } from "./git-objects.ts";

const TIMEOUT_MS = 10_000;
/** Far above any real workflow or action file. */
const MAX_FILE_BYTES = 1024 * 1024;
const FILES = [
  ".github/workflows/*.yml",
  ".github/workflows/*.yaml",
  "**/action.yml",
  "**/action.yaml",
].map((pattern) => `:(glob)${pattern}`);
const PIN = /^\w[\w.-]*\/[\w.-]+(?:\/[^@\s]+)?@([0-9a-f]{40})$/i;

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * The commit ids pinned by one file, in lower case. Parsed as YAML, so only the
 * `uses` key of a job or step counts, not a comment or script text.
 */
export function pinnedCommits(text: string): string[] {
  let doc: Record<string, unknown>;
  try {
    doc = record(yaml.load(text));
  } catch {
    return [];
  }
  const jobs = Object.values(record(doc.jobs)).map(record);
  const steps = [...jobs, record(doc.runs)].flatMap((j) => list(j.steps));
  return [...jobs, ...steps.map(record)].flatMap(({ uses }) => {
    const oid = typeof uses === "string" ? PIN.exec(uses)?.[1] : undefined;
    return oid ? [oid.toLowerCase()] : [];
  });
}

/** The workflow and action files of a repo that git does not ignore. */
function actionFiles(repo: string): string[] {
  const r = spawnSync(
    "git",
    [
      "-C",
      repo,
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ...FILES,
    ],
    {
      env: gitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: TIMEOUT_MS,
    },
  );
  return r.status === 0
    ? r.stdout
        .split("\0")
        .filter(Boolean)
        .map((file) => join(repo, file))
    : [];
}

function pinsOfFile(file: string): string[] {
  try {
    // Not a link, which could lead anywhere.
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return [];
    return pinnedCommits(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}

/** The files are read once, at the first lookup. */
export function pinnedCommitLookup(repos: string[]): (hex: string) => boolean {
  let pins: Set<string> | undefined;
  return (hex) => {
    pins ??= new Set(repos.flatMap(actionFiles).flatMap(pinsOfFile));
    return pins.has(hex.toLowerCase());
  };
}
