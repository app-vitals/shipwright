#!/usr/bin/env bun
// Private-detail check for /review (spec Feature 4). Rewrites anything in a
// built review JSON (body + inline comments) that reveals a private repo.
//
// Mechanical, not model-driven: the search starts from the review text and
// only looks up strings that appear in it; it never compares whole repos.
//
// CLI (JSON arg or stdin); always prints a result and exits 0:
//   bun run plugins/shipwright/scripts/check-review-disclosure.ts '{"review":{"body":"Verdict: COMMENT","comments":[]},"repo":"org/repo","workspaceRoot":"/w","diff":"..."}'
// Result: {status: "unchanged"|"rewritten"|"fallback"|"held"|"error", reason: "none"|"hit"|"timeout"|"error", durationMs, review, rewritten: [{kind, path?, line?, original}]}
// `rewritten[].original` is private: keep it in the local review file and the
// review pass record only, never in the posted JSON.
// With `prNumber` and `review.commit_id` in the input, status, reason and
// duration (nothing else) are also saved under the home directory for
// write-review-pass.ts (scan-result.ts).
//
// Standalone: no @app-vitals/agent-lib import, so the plugin stays installable
// from the plugin cache.

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RepoDir, resolveRepoDirs } from "./check-helpers";
import {
  classifyPrRepo,
  classifySibling,
  ghLookup,
  parseSiblingMode,
  type RepoLookup,
} from "./review-visibility";
import { clearScanResult, saveScanResult, scanResultHome } from "./scan-result";

/**
 * Replacement text for a rewritten finding. patch recognises it by this constant.
 */
export const FIXED_TEXT =
  "This change does not match code in another repository. Details are in the private review record.";

export const DEFAULT_TIMEOUT_MS = 30_000;
/** Length of a copied run that counts as private code. */
export const MIN_COPIED_RUN = 40;
const MAX_WINDOWS = 50_000;

export type ReviewComment = { body: string; [k: string]: unknown };
export type ReviewJson = {
  body: string;
  comments?: ReviewComment[];
  [k: string]: unknown;
};
export type Rewritten = {
  kind: "body" | "comment";
  path?: string | null;
  line?: number | null;
  original: string;
};
/** Why the check ended as it did: nothing found, a hit, the deadline, or a failure. */
export type DisclosureReason = "none" | "hit" | "timeout" | "error" | "mode";
export type DisclosureResult = {
  status: "unchanged" | "rewritten" | "fallback" | "held" | "error" | "skipped";
  review: ReviewJson;
  rewritten: Rewritten[];
  /** `report-private` only: inline findings taken out of the review and held as advisory. */
  held?: HeldRef[];
  reason: DisclosureReason;
  /** Elapsed wall time of the whole check in ms. */
  durationMs: number;
};
/** An inline finding held as advisory (`report-private`): never posted. */
export type HeldRef = { path: string | null; line: number | null };
type Outcome = Omit<DisclosureResult, "reason" | "durationMs">;
export type DisclosureInput = {
  review: ReviewJson;
  /** "org/repo" of the pull request. */
  repo: string;
  workspaceRoot: string;
  /** With `review.commit_id`, keys the saved scan result; omitted: none saved. */
  prNumber?: number;
  /** Unified diff of the pull request; its text and added paths do not count as private. */
  diff?: string;
  /** Per-attempt limit in ms; defaults to 30 s. */
  timeoutMs?: number;
  /**
   * Sibling rollout mode. `report-private` holds affected findings as advisory
   * (no placeholder text); `enforce` keeps the rewrite and fallback; `off`,
   * `report` and anything unknown skip the check (status `skipped`, reason
   * `mode`). Omitted: read from SHIPWRIGHT_REVIEW_SIBLINGS.
   */
  mode?: string;
  /**
   * `report-private` on a scan failure: the inline findings from reviewers that
   * opened a private sibling. Omit (or pass null) when no reviewer reported its
   * reads: then every finding is held.
   */
  eligible?: HeldRef[] | null;
};
export type DisclosureDeps = {
  lookup?: RepoLookup;
  /** Defaults to `resolveRepoDirs` (not `resolveScopedRepos`, which fails open to []). */
  findDirs?: (workspaceRoot: string) => RepoDir[];
  timeoutMs?: number;
  /** Environment read for the default mode; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
};

/** The proof line the review skill specifies for Step 10.4. */
export function proofLine(
  r: Pick<DisclosureResult, "status" | "reason" | "durationMs">,
): string {
  return r.status === "skipped"
    ? `10.4 private-detail check: skipped (${r.reason})`
    : `10.4 private-detail check: ${r.status} (${r.reason}, ${r.durationMs} ms)`;
}

/** Effective sibling mode: the passed one, else the environment's; unknown means `report`. */
function effectiveMode(
  mode: string | undefined,
  env: Record<string, string | undefined> = process.env,
) {
  return parseSiblingMode(mode ?? env.SHIPWRIGHT_REVIEW_SIBLINGS);
}

function skippedResult(review: ReviewJson, start: number): DisclosureResult {
  return {
    status: "skipped",
    review,
    rewritten: [],
    reason: "mode",
    durationMs: Date.now() - start,
  };
}

export class DeadlineError extends Error {}

// ─── Text structure ──────────────────────────────────────────────────────────

/**
 * A `Verdict:` line. Group 1 is the protected label (`Verdict: COMMENT`),
 * group 2 the separator after it; the summary that follows is ordinary text
 * and goes through the same check as the rest of the body.
 */
const VERDICT_LINE_RE =
  /^(\s*\**verdict\**\s*:\**(?:\s*\**(?:approve|comment)\b\**)?)(\s*(?:[—–-]+\s*)?)/i;
const REPORTED_BY_RE = /^\s*Reported by:/i;
const ROSTER_HEAD_RE = /^\s*Reviewers:\s*$/;
const ROSTER_ITEM_RE = /^\s*-\s+\S.*\(.*\)\s*$/;

/** Protected head of a line: the `Verdict: <LABEL>` prefix plus separator, else "". */
export function verdictPrefix(line: string): string {
  const m = VERDICT_LINE_RE.exec(line);
  return m ? m[1] + m[2] : "";
}

/**
 * Per-line flags: true when the whole line must never be rewritten (roster and
 * `Reported by:` lines). A `Verdict:` line is not listed: only its label is
 * protected (see `verdictPrefix`), its summary is checked like any text.
 */
export function protectedLines(text: string): boolean[] {
  const lines = text.split("\n");
  const flags = lines.map((l) => REPORTED_BY_RE.test(l));
  for (let i = 0; i < lines.length; i++) {
    if (!ROSTER_HEAD_RE.test(lines[i])) continue;
    flags[i] = true;
    for (let j = i + 1; j < lines.length && ROSTER_ITEM_RE.test(lines[j]); j++)
      flags[j] = true;
  }
  return flags;
}

type Unit = { id: number; text: string };

/** Split a line into alternating sentence / whitespace pieces (rejoins losslessly). */
function splitSentences(line: string): string[] {
  return line.split(/(?<=[.!?])(\s+)/);
}

// ─── Matching ────────────────────────────────────────────────────────────────

type Ctx = {
  prRepo: string;
  prDir?: string;
  diff: string;
  clones: RepoDir[];
  deadline: number;
};

function remaining(ctx: Ctx): number {
  const ms = ctx.deadline - Date.now();
  if (ms <= 0) throw new DeadlineError("timeout");
  return ms;
}

/**
 * Search the tracked files of a clone with `git grep`, so installed
 * dependencies, build output and other ignored or untracked files are never read.
 */
function grep(
  ctx: Ctx,
  args: string[],
  cwd: string,
): { found: boolean; stdout: string } {
  const r = spawnSync("git", ["grep", ...args], {
    cwd,
    encoding: "utf8",
    timeout: remaining(ctx),
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C" },
  });
  if (r.error) {
    if ((r.error as NodeJS.ErrnoException).code === "ETIMEDOUT")
      throw new DeadlineError("timeout");
    throw r.error;
  }
  if (r.status === 1) return { found: false, stdout: "" };
  if (r.status !== 0) throw new Error(`git grep failed: ${r.stderr}`);
  return { found: true, stdout: r.stdout };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True when `needle` occurs in the PR's repo checkout or diff. */
function inPrRepo(ctx: Ctx, needle: string, wholeWord: boolean): boolean {
  if (ctx.diff.toLowerCase().includes(needle.toLowerCase())) return true;
  if (!ctx.prDir) return false;
  const flags = wholeWord ? "-IFiw" : "-IFi";
  return grep(ctx, [flags, "-q", "-e", needle], ctx.prDir).found;
}

function diffPaths(diff: string): Set<string> {
  const out = new Set<string>();
  for (const m of diff.matchAll(/^\+\+\+ b\/(.+)$/gm)) out.add(m[1].trim());
  for (const m of diff.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) {
    out.add(m[1]);
    out.add(m[2]);
  }
  return out;
}

const PATH_RE = /(?:[\w@.+-]+\/)+[\w@.+-]+/g;

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function nameHits(ctx: Ctx, clone: RepoDir, text: string): boolean {
  const bare = clone.repo.split("/").pop() ?? clone.repo;
  const prBare = ctx.prRepo.split("/").pop() ?? ctx.prRepo;
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the repo name is passed through escapeRe, so it matches only as literal text
  if (new RegExp(escapeRe(clone.repo), "i").test(text)) {
    if (!inPrRepo(ctx, clone.repo, false)) return true;
  }
  if (bare.toLowerCase() === prBare.toLowerCase()) return false;
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the repo name is passed through escapeRe inside fixed boundary assertions
  if (new RegExp(`(?<![\\w-])${escapeRe(bare)}(?![\\w-])`, "i").test(text)) {
    return !inPrRepo(ctx, bare, true);
  }
  return false;
}

function pathHits(ctx: Ctx, clone: RepoDir, text: string, dpaths: Set<string>) {
  for (const m of text.matchAll(PATH_RE)) {
    const tok = m[0].replace(/\.+$/, "");
    if (tok.split("/").includes("..") || tok.startsWith("/")) continue;
    if (!isFile(join(clone.dir, tok))) continue;
    if (dpaths.has(tok)) continue;
    if (ctx.prDir && existsSync(join(ctx.prDir, tok))) continue;
    return true;
  }
  return false;
}

function windowsOf(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length < MIN_COPIED_RUN) continue;
    for (let i = 0; i + MIN_COPIED_RUN <= line.length; i++) {
      const w = line.slice(i, i + MIN_COPIED_RUN);
      if (new Set(w).size >= 8) out.push(w);
    }
  }
  return out;
}

/** Windows of the review text that occur in the clone but not in the PR's repo or diff. */
function copiedWindows(ctx: Ctx, clone: RepoDir, windows: string[]): string[] {
  if (windows.length === 0) return [];
  const tmp = mkdtempSync(join(tmpdir(), "disclosure-"));
  try {
    const pats = join(tmp, "pats");
    writeFileSync(pats, `${windows.join("\n")}\n`);
    const hit = grep(ctx, ["-IFho", "-f", pats], clone.dir);
    if (!hit.found) return [];
    // Every pattern is exactly MIN_COPIED_RUN long, so each -o line is one window.
    const confirmed = [...new Set(hit.stdout.split("\n").filter(Boolean))];
    const notInDiff = confirmed.filter((w) => !ctx.diff.includes(w));
    if (notInDiff.length === 0) return [];
    if (!ctx.prDir) return notInDiff;
    writeFileSync(pats, `${notInDiff.join("\n")}\n`);
    const inPr = grep(ctx, ["-IFho", "-f", pats], ctx.prDir);
    const inPrSet = new Set(inPr.stdout.split("\n"));
    return notInDiff.filter((w) => !inPrSet.has(w));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Ids of units whose text reveals a private clone. */
export function findLeakyUnits(units: Unit[], ctx: Ctx): Set<number> {
  const hits = new Set<number>();
  if (units.length === 0 || ctx.clones.length === 0) return hits;
  const dpaths = diffPaths(ctx.diff);
  const unitWindows = new Map<number, string[]>();
  const all = new Set<string>();
  for (const u of units) {
    const w = windowsOf(u.text);
    unitWindows.set(u.id, w);
    for (const x of w) all.add(x);
  }
  if (all.size > MAX_WINDOWS) throw new Error("review text too large to scan");
  const windows = [...all];

  for (const clone of ctx.clones) {
    for (const u of units) {
      if (hits.has(u.id)) continue;
      if (nameHits(ctx, clone, u.text) || pathHits(ctx, clone, u.text, dpaths))
        hits.add(u.id);
    }
    const copied = copiedWindows(ctx, clone, windows);
    if (copied.length > 0) {
      const set = new Set(copied);
      for (const u of units) {
        if ((unitWindows.get(u.id) ?? []).some((w) => set.has(w)))
          hits.add(u.id);
      }
    }
  }
  return hits;
}

// ─── Rewriting ───────────────────────────────────────────────────────────────

type Plan = {
  /** body line index -> sentence piece indexes (of the line after its verdict prefix) to replace */
  bodyUnits: { id: number; line: number; piece: number; text: string }[];
  commentUnits: { id: number; index: number; text: string }[];
  units: Unit[];
};

function commentRewritable(body: string): string {
  const flags = protectedLines(body);
  return body
    .split("\n")
    .filter((_, i) => !flags[i])
    .join("\n");
}

function buildPlan(review: ReviewJson): Plan {
  const units: Unit[] = [];
  const bodyUnits: Plan["bodyUnits"] = [];
  const commentUnits: Plan["commentUnits"] = [];
  const lines = review.body.split("\n");
  const flags = protectedLines(review.body);
  lines.forEach((line, li) => {
    if (flags[li]) return;
    splitSentences(line.slice(verdictPrefix(line).length)).forEach(
      (piece, pi) => {
        if (pi % 2 === 1 || piece.trim() === "") return;
        const u = { id: units.length, text: piece };
        units.push(u);
        bodyUnits.push({ id: u.id, line: li, piece: pi, text: piece });
      },
    );
  });
  (review.comments ?? []).forEach((c, index) => {
    const text = commentRewritable(typeof c.body === "string" ? c.body : "");
    if (text.trim() === "") return;
    const u = { id: units.length, text };
    units.push(u);
    commentUnits.push({ id: u.id, index, text });
  });
  return { bodyUnits, commentUnits, units };
}

function rewriteComment(c: ReviewComment): ReviewComment {
  const flags = protectedLines(c.body);
  const kept = c.body.split("\n").filter((_, i) => flags[i]);
  return {
    ...c,
    body: [FIXED_TEXT, ...(kept.length ? ["", ...kept] : [])].join("\n"),
  };
}

function commentRef(c: ReviewComment) {
  return {
    path: (c.path as string | undefined) ?? null,
    line: (c.line as number | undefined) ?? null,
  };
}

function applyHits(review: ReviewJson, plan: Plan, hits: Set<number>) {
  const rewritten: Rewritten[] = [];
  const lines = review.body.split("\n");
  const pieces = new Map<number, string[]>();
  for (const b of plan.bodyUnits) {
    if (!hits.has(b.id)) continue;
    const line = lines[b.line];
    const p =
      pieces.get(b.line) ??
      splitSentences(line.slice(verdictPrefix(line).length));
    rewritten.push({ kind: "body", original: p[b.piece] });
    p[b.piece] = FIXED_TEXT;
    pieces.set(b.line, p);
  }
  for (const [li, p] of pieces)
    lines[li] = verdictPrefix(lines[li]) + p.join("");
  const out: ReviewJson = { ...review, body: lines.join("\n") };
  if (review.comments) {
    const cs = [...review.comments];
    for (const cu of plan.commentUnits) {
      if (!hits.has(cu.id)) continue;
      rewritten.push({
        kind: "comment",
        ...commentRef(cs[cu.index]),
        original: cs[cu.index].body,
      });
      cs[cu.index] = rewriteComment(cs[cu.index]);
    }
    out.comments = cs;
  }
  return { review: out, rewritten };
}

/**
 * `report-private` on a scan hit: drop each flagged inline finding and each
 * flagged body sentence outright (no placeholder), keeping the protected lines.
 */
function holdHits(review: ReviewJson, plan: Plan, hits: Set<number>): Outcome {
  const rewritten: Rewritten[] = [];
  const held: HeldRef[] = [];
  const kept: ReviewComment[] = [];
  const lines = review.body.split("\n");
  const pieces = new Map<number, string[]>();
  for (const b of plan.bodyUnits) {
    if (!hits.has(b.id)) continue;
    const line = lines[b.line];
    const p =
      pieces.get(b.line) ??
      splitSentences(line.slice(verdictPrefix(line).length));
    rewritten.push({ kind: "body", original: p[b.piece] });
    p[b.piece] = "";
    pieces.set(b.line, p);
  }
  for (const [li, p] of pieces)
    lines[li] = (verdictPrefix(lines[li]) + p.join("")).trimEnd();
  const flagged = new Set(
    plan.commentUnits.filter((c) => hits.has(c.id)).map((c) => c.index),
  );
  (review.comments ?? []).forEach((c, i) => {
    if (!flagged.has(i)) {
      kept.push(c);
      return;
    }
    held.push(commentRef(c));
    rewritten.push({ kind: "comment", ...commentRef(c), original: c.body });
  });
  // Body sentences held count as findings too: the count is of what was removed.
  const bodyHeld = rewritten.filter((r) => r.kind === "body").length;
  for (let i = 0; i < bodyHeld; i++) held.push({ path: null, line: null });
  return heldOutcome(review, kept, held, rewritten, lines.join("\n"));
}

/** `N findings` / `1 finding`. */
const countOf = (n: number) => `${n} finding${n === 1 ? "" : "s"}`;

/**
 * Last resort: every finding becomes the fixed text; body = the `Verdict:`
 * label only + a findings count + fixed text + roster. The verdict summary is
 * dropped, as in `holdReview`: the scan failed, so it was never checked and
 * could name private details.
 */
export function fallbackReview(review: ReviewJson): Outcome {
  const rewritten: Rewritten[] = [];
  const lines = review.body.split("\n");
  const flags = protectedLines(review.body);
  const head = lines.flatMap((l) => {
    const m = VERDICT_LINE_RE.exec(l);
    return m ? [m[1]] : [];
  });
  const tail = lines.filter((_, i) => flags[i]);
  const count = review.comments?.length ?? 0;
  const body = [
    ...head,
    `${countOf(count)} replaced.`,
    FIXED_TEXT,
    ...tail,
  ].join("\n");
  rewritten.push({ kind: "body", original: review.body });
  const out: ReviewJson = { ...review, body };
  if (review.comments) {
    out.comments = review.comments.map((c) => {
      rewritten.push({
        kind: "comment",
        ...commentRef(c),
        original: c.body,
      });
      return rewriteComment(c);
    });
  }
  return { status: "fallback", review: out, rewritten };
}

const sameRef = (a: HeldRef, c: ReviewComment) =>
  a.path === commentRef(c).path && a.line === commentRef(c).line;

/** The generic held sentence (Step 8 and this check share it). */
const HELD_SENTENCE_RE = /\b(\d+) findings? held for review\./;

/**
 * Add `n` to the body's held sentence: bump the existing one (Step 8 may have
 * written it already) so the body never carries two, else insert one right
 * after the `Verdict:` line.
 */
export function addHeldCount(body: string, n: number): string {
  if (n === 0) return body;
  const lines = body.split("\n");
  const i = lines.findIndex((l) => HELD_SENTENCE_RE.test(l));
  if (i !== -1) {
    lines[i] = lines[i].replace(
      HELD_SENTENCE_RE,
      (_, k: string) => `${countOf(Number(k) + n)} held for review.`,
    );
    return lines.join("\n");
  }
  const at = lines.findIndex((l) => VERDICT_LINE_RE.test(l));
  lines.splice(
    at === -1 ? lines.length : at + 1,
    0,
    `${countOf(n)} held for review.`,
  );
  return lines.join("\n");
}

/**
 * `report-private` on a scan failure: take the chosen inline findings out of
 * the review with no placeholder text, and say only how many were held.
 * `eligible` null/absent holds every inline finding. Unless `eligible` is an
 * empty list (no reviewer opened a private sibling), the body is cut too: the
 * scan could not rule out a leak in the verdict summary or a finding folded
 * into the body, so it keeps only the `Verdict:` label, the held sentence and
 * the protected lines (roster, `Reported by:`), and the cut body counts as one
 * held finding. Originals go to `rewritten` (private record).
 */
export function holdReview(
  review: ReviewJson,
  eligible?: HeldRef[] | null,
): Outcome {
  const rewritten: Rewritten[] = [];
  const held: HeldRef[] = [];
  const kept: ReviewComment[] = [];
  for (const c of review.comments ?? []) {
    if (eligible && !eligible.some((e) => sameRef(e, c))) {
      kept.push(c);
      continue;
    }
    held.push(commentRef(c));
    rewritten.push({ kind: "comment", ...commentRef(c), original: c.body });
  }
  if (eligible && eligible.length === 0)
    return heldOutcome(review, kept, held, rewritten);
  const lines = review.body.split("\n");
  const flags = protectedLines(review.body);
  const prior = HELD_SENTENCE_RE.exec(review.body);
  const head: string[] = [];
  let cutText = false;
  lines.forEach((l, i) => {
    if (flags[i]) return;
    const m = VERDICT_LINE_RE.exec(l);
    if (m) head.push(m[1]);
    const rest = (m ? l.slice(m[0].length) : l)
      .replace(HELD_SENTENCE_RE, "")
      .trim();
    if (rest) cutText = true;
  });
  if (cutText) {
    held.push({ path: null, line: null });
    rewritten.push({ kind: "body", original: review.body });
  }
  const total = (prior ? Number(prior[1]) : 0) + held.length;
  const body = [
    ...head,
    ...(total ? [`${countOf(total)} held for review.`] : []),
    ...lines.filter((_, i) => flags[i]),
  ].join("\n");
  const out: ReviewJson = { ...review, body };
  if (review.comments) out.comments = kept;
  return { status: "held", review: out, rewritten, held };
}

function heldOutcome(
  review: ReviewJson,
  kept: ReviewComment[],
  held: HeldRef[],
  rewritten: Rewritten[],
  body: string = review.body,
): Outcome {
  const out: ReviewJson = { ...review, body: addHeldCount(body, held.length) };
  if (review.comments) out.comments = kept;
  return { status: "held", review: out, rewritten, held };
}

/** Map how a check ended to its reason. A thrown DeadlineError is a timeout, any other throw an error. */
export function reasonOf(
  status: DisclosureResult["status"],
  err?: unknown,
): DisclosureReason {
  if (err instanceof DeadlineError) return "timeout";
  if (err !== undefined) return "error";
  if (status === "rewritten" || status === "fallback" || status === "held")
    return "hit";
  return status === "error" ? "error" : "none";
}

// ─── Orchestration ───────────────────────────────────────────────────────────

async function attempt(
  input: DisclosureInput,
  deps: DisclosureDeps,
): Promise<Outcome> {
  const { review, repo, workspaceRoot } = input;
  const lookup = deps.lookup ?? ghLookup;

  let prRaw: string | null | undefined;
  try {
    prRaw = await lookup.repoVisibility(repo);
  } catch {
    prRaw = undefined;
  }
  if (classifyPrRepo(prRaw) === "private")
    return { status: "unchanged", review, rewritten: [] };

  const dirs = (deps.findDirs ?? resolveRepoDirs)(workspaceRoot);
  const prDir = dirs.find((d) => d.repo === repo)?.dir;
  const clones: RepoDir[] = [];
  for (const d of dirs) {
    if (d.repo === repo) continue;
    let raw: string | null | undefined;
    try {
      raw = await lookup.repoVisibility(d.repo);
    } catch {
      raw = undefined;
    }
    if (classifySibling(raw) === "private") clones.push(d);
  }
  if (clones.length === 0)
    return { status: "unchanged", review, rewritten: [] };

  // The time limit covers the search only. Visibility lookups run first and are
  // bounded per call (15 s for `gh`), so slow lookups cannot use it up.
  const deadline = Date.now() + (deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const plan = buildPlan(review);
  const hits = findLeakyUnits(plan.units, {
    prRepo: repo,
    prDir,
    diff: input.diff ?? "",
    clones,
    deadline,
  });
  if (hits.size === 0) return { status: "unchanged", review, rewritten: [] };
  if (input.mode === "report-private") return holdHits(review, plan, hits);
  const { review: out, rewritten } = applyHits(review, plan, hits);
  return { status: "rewritten", review: out, rewritten };
}

/** Caches visibility lookups so the retry does not repeat them; a failed lookup stays failed. */
function memoLookup(lookup: RepoLookup): RepoLookup {
  const cache = new Map<string, Promise<string | null | undefined>>();
  return {
    isCrossRepository: (repo, prNumber) =>
      lookup.isCrossRepository(repo, prNumber),
    repoVisibility: (repo) => {
      let p = cache.get(repo);
      if (!p) {
        p = lookup.repoVisibility(repo);
        cache.set(repo, p);
      }
      return p;
    },
  };
}

/** Never throws: error or timeout is retried once, then every finding is replaced. */
export async function checkReviewDisclosure(
  input: DisclosureInput,
  deps: DisclosureDeps = {},
): Promise<DisclosureResult> {
  const start = Date.now();
  const mode = effectiveMode(input.mode, deps.env);
  if (mode !== "report-private" && mode !== "enforce")
    return skippedResult(input.review, start);
  input = { ...input, mode };
  const lookup = memoLookup(deps.lookup ?? ghLookup);
  let lastErr: unknown = new Error("unknown");
  for (let i = 0; i < 2; i++) {
    try {
      const out = await attempt(input, { ...deps, lookup });
      return {
        ...out,
        reason: reasonOf(out.status),
        durationMs: Date.now() - start,
      };
    } catch (e) {
      lastErr = e; // retry once, then fall through to the fallback
    }
  }
  const failure =
    input.mode === "report-private"
      ? holdReview(input.review, input.eligible)
      : fallbackReview(input.review);
  return {
    ...failure,
    reason:
      reasonOf("fallback", lastErr) === "hit"
        ? "error"
        : reasonOf("fallback", lastErr),
    durationMs: Date.now() - start,
  };
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const arg = process.argv[2];
  const raw = arg && arg.length > 0 ? arg : await Bun.stdin.text();
  let result: DisclosureResult;
  let parsed: DisclosureInput | undefined;
  /** Identity of the saved result; an incomplete one saves nothing. */
  const identity = () => ({
    repo: parsed?.repo as string,
    prNumber: parsed?.prNumber as number,
    commitSha: parsed?.review?.commit_id as string,
  });
  try {
    parsed = JSON.parse(raw) as DisclosureInput;
    // A run killed part-way must not leave an earlier result of this head.
    clearScanResult(scanResultHome(process.env), identity());
    if (typeof parsed?.review?.body !== "string") throw new Error("no body");
    const t = parsed.timeoutMs;
    result = await checkReviewDisclosure(
      parsed,
      typeof t === "number" && Number.isFinite(t) ? { timeoutMs: t } : {},
    );
  } catch {
    // Unusable input: still exit 0; fall back when a review is present.
    const review = parsed?.review;
    const skipped =
      review &&
      typeof review.body === "string" &&
      !["report-private", "enforce"].includes(effectiveMode(parsed?.mode));
    result = skipped
      ? skippedResult(review, Date.now())
      : review && typeof review.body === "string"
        ? {
            ...(parsed?.mode === "report-private"
              ? holdReview(review, parsed.eligible)
              : fallbackReview(review)),
            reason: "error",
            durationMs: 0,
          }
        : {
            status: "error",
            review: review as ReviewJson,
            rewritten: [],
            reason: "error",
            durationMs: 0,
          };
  }
  if (parsed) saveScanResult(scanResultHome(process.env), identity(), result);
  console.log(JSON.stringify(result));
  console.error(proofLine(result));
  process.exit(0);
}
