/**
 * plugins/shipwright/scripts/learn-dream-tasks.ts
 *
 * Task builder for /learn-dream routing. Turns the dreamer's routed candidates
 * into task-store task objects with repo and branch guarantees: every emitted
 * task has a valid `org/repo`, a non-empty `docs/learn-dream-{slug}-{hash6}`
 * branch and a stable id `learn-dream-{org-repo}-{hash6}-{YYYY-Www}`.
 *
 * Exports: buildLearnDreamTasks, learningHash, fetchCoveredRepos,
 *          fetchActiveTasks
 * CLI:     bun learn-dream-tasks.ts [candidates.json|-] [--week YYYY-Www]
 *          reads candidates (file or stdin), checks repo scope
 *          (GET /sessions/preflight/scope) and active tasks (GET /tasks) using
 *          SHIPWRIGHT_TASK_STORE_URL / SHIPWRIGHT_TASK_STORE_TOKEN, and prints
 *          {tasks, invalid, unroutable, deduped} as JSON.
 *
 * The builder is pure and deterministic: same candidates + covered set +
 * active tasks + week => same output. Candidates for repos outside the
 * caller's scope are returned as `unroutable`, never emitted. Active tasks
 * (pending / in_progress / blocked) with the same id, or the same repo and
 * hash6 in any week, suppress re-emission.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { SystemClock } from "./clock.ts";
import { isoWeek } from "./entropy-baseline.ts";

export type CandidateRoute = "auto" | "review";
export type CandidateKind = "add" | "edit" | "prune";

export interface LearnDreamCandidate {
  kind: CandidateKind;
  repo: string;
  file: string;
  change: string;
  evidence: string[];
  route: CandidateRoute;
  needs_review: string | null;
  local_justification: string | null;
}

export interface LearnDreamTask {
  id: string;
  title: string;
  source: "learn-dream";
  originKind: "cron";
  originRef: "learn-dream";
  repo: string;
  kind: "dev";
  branch: string;
  layer: "Shared";
  status: "pending" | "blocked";
  hitl: false;
  blockedReason?: string;
  description: string;
}

export interface ActiveTask {
  id: string;
  repo?: string | null;
  branch?: string | null;
}

export interface BuildResult {
  tasks: LearnDreamTask[];
  invalid: { candidate: unknown; reason: string }[];
  unroutable: { candidate: LearnDreamCandidate; reason: string }[];
  deduped: { candidate: LearnDreamCandidate; id: string; reason: string }[];
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WEEK_RE = /^\d{4}-W\d{2}$/;
const KINDS: readonly string[] = ["add", "edit", "prune"];
const SLUG_MAX = 40;
const TITLE_MAX = 72;
const BRANCH_PREFIX = "docs/learn-dream-";

const normalizeChange = (s: string) =>
  s.toLowerCase().replace(/\s+/g, " ").trim();

/** First 6 hex of sha256(repo|file|normalized change). */
export function learningHash(
  c: Pick<LearnDreamCandidate, "repo" | "file" | "change">,
): string {
  return createHash("sha256")
    .update(`${c.repo}|${c.file}|${normalizeChange(c.change)}`)
    .digest("hex")
    .slice(0, 6);
}

/** Kebab-cased basename without extension, sanitized and length-capped. */
function fileSlug(file: string): string {
  const base = file.split("/").pop() ?? "";
  const stem = base.replace(/\.[^.]*$/, "") || base;
  return stem
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/, "");
}

const repoSlug = (repo: string) =>
  repo
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

function validate(c: unknown): string | null {
  if (typeof c !== "object" || c === null) return "candidate is not an object";
  const x = c as Record<string, unknown>;
  if (typeof x.repo !== "string" || !REPO_RE.test(x.repo))
    return "repo is missing or not org/repo";
  if (typeof x.kind !== "string" || !KINDS.includes(x.kind))
    return `invalid kind: ${String(x.kind)}`;
  if (typeof x.file !== "string" || !fileSlug(x.file))
    return "file is missing or yields no usable branch slug";
  if (typeof x.change !== "string" || !normalizeChange(x.change))
    return "change is missing or empty";
  if (x.route !== "auto" && x.route !== "review")
    return `invalid route: ${String(x.route)}`;
  if (
    x.route === "review" &&
    (typeof x.needs_review !== "string" || !x.needs_review.trim())
  )
    return "review route requires needs_review";
  return null;
}

function describeTask(c: LearnDreamCandidate): string {
  const lines = [
    `Learn-dream ${c.kind} for ${c.file} in ${c.repo}.`,
    "",
    `Kind: ${c.kind}`,
    `File: ${c.file}`,
    "",
    "Change:",
    c.change.trim(),
    "",
    "Evidence:",
    ...(Array.isArray(c.evidence) && c.evidence.length
      ? c.evidence.map((e) => `- ${e}`)
      : ["- (none provided)"]),
  ];
  if (c.local_justification)
    lines.push("", `Local justification: ${c.local_justification}`);
  lines.push("", `Route: ${c.route}`);
  return lines.join("\n");
}

function buildTask(
  c: LearnDreamCandidate,
  hash: string,
  week: string,
): LearnDreamTask {
  const prefix = /\.mdx?$/i.test(c.file) ? "docs" : "chore";
  const firstLine = c.change.trim().split("\n")[0].trim();
  const summary =
    firstLine.length > TITLE_MAX
      ? `${firstLine.slice(0, TITLE_MAX - 1)}…`
      : firstLine;
  const base = {
    id: `learn-dream-${repoSlug(c.repo)}-${hash}-${week}`,
    title: `${prefix}: ${c.kind} learning in ${c.file} — ${summary}`,
    source: "learn-dream" as const,
    originKind: "cron" as const,
    originRef: "learn-dream" as const,
    repo: c.repo,
    kind: "dev" as const,
    branch: `${BRANCH_PREFIX}${fileSlug(c.file)}-${hash}`,
    layer: "Shared" as const,
    hitl: false as const,
    description: describeTask(c),
  };
  return c.route === "review"
    ? {
        ...base,
        status: "blocked",
        blockedReason: `needs-review: ${(c.needs_review as string).trim()}`,
      }
    : { ...base, status: "pending" };
}

/** Does an active task already cover this (repo, hash6), in any week? */
function activeMatches(
  a: ActiveTask,
  c: LearnDreamCandidate,
  id: string,
  hash: string,
) {
  if (a.id === id) return true;
  if (a.repo?.toLowerCase() !== c.repo.toLowerCase()) return false;
  return (
    (a.id.startsWith(`learn-dream-${repoSlug(c.repo)}-${hash}-`) &&
      WEEK_RE.test(
        a.id.slice(`learn-dream-${repoSlug(c.repo)}-${hash}-`.length),
      )) ||
    (typeof a.branch === "string" &&
      a.branch.startsWith(BRANCH_PREFIX) &&
      a.branch.endsWith(`-${hash}`))
  );
}

export function buildLearnDreamTasks(
  candidates: LearnDreamCandidate[],
  coveredRepos: ReadonlySet<string>,
  activeTasks: ActiveTask[],
  week: string,
): BuildResult {
  const covered = new Set([...coveredRepos].map((r) => r.toLowerCase()));
  const out: BuildResult = {
    tasks: [],
    invalid: [],
    unroutable: [],
    deduped: [],
  };
  const seen = new Set<string>();
  for (const raw of candidates) {
    const reason = validate(raw);
    if (reason) {
      out.invalid.push({ candidate: raw, reason });
      continue;
    }
    const c = raw;
    if (!covered.has(c.repo.toLowerCase())) {
      out.unroutable.push({
        candidate: c,
        reason: `repo ${c.repo} is outside the caller's scope`,
      });
      continue;
    }
    const hash = learningHash(c);
    const task = buildTask(c, hash, week);
    const key = `${c.repo.toLowerCase()}|${hash}`;
    if (seen.has(key)) {
      out.deduped.push({
        candidate: c,
        id: task.id,
        reason: "duplicate in batch",
      });
      continue;
    }
    seen.add(key);
    if (activeTasks.some((a) => activeMatches(a, c, task.id, hash))) {
      out.deduped.push({
        candidate: c,
        id: task.id,
        reason: "active task exists",
      });
      continue;
    }
    out.tasks.push(task);
  }
  return out;
}

// ─── Task-store helpers (injectable fetch) ────────────────────────────────────

export interface StoreOpts {
  baseUrl: string;
  token: string;
  fetchFn?: typeof fetch;
}

async function getJson(
  path: string,
  o: StoreOpts,
): Promise<Record<string, unknown>> {
  const f = o.fetchFn ?? fetch;
  const res = await f(`${o.baseUrl.replace(/\/+$/, "")}${path}`, {
    headers: { Authorization: `Bearer ${o.token}` },
  });
  if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

/** GET /sessions/preflight/scope?repo=... → the set of repos the token may write to. */
export async function fetchCoveredRepos(
  repos: string[],
  o: StoreOpts,
): Promise<Set<string>> {
  const unique = [...new Set(repos)];
  if (unique.length === 0) return new Set();
  const qs = unique.map((r) => `repo=${encodeURIComponent(r)}`).join("&");
  const body = await getJson(`/sessions/preflight/scope?${qs}`, o);
  return new Set(Array.isArray(body.covered) ? (body.covered as string[]) : []);
}

const ACTIVE_STATUSES = ["pending", "in_progress", "blocked"] as const;

/** GET /tasks?status=...&limit=1000 for each active status, following nextCursor. */
export async function fetchActiveTasks(o: StoreOpts): Promise<ActiveTask[]> {
  const all: ActiveTask[] = [];
  for (const status of ACTIVE_STATUSES) {
    let cursor: string | null = null;
    do {
      const qs: string = `status=${status}&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const body = await getJson(`/tasks?${qs}`, o);
      for (const t of (body.tasks as ActiveTask[] | undefined) ?? [])
        all.push({ id: t.id, repo: t.repo ?? null, branch: t.branch ?? null });
      cursor = typeof body.nextCursor === "string" ? body.nextCursor : null;
    } while (cursor);
  }
  return all;
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

async function main(argv: string[]): Promise<void> {
  const args = [...argv];
  let week = isoWeek(SystemClock().now());
  const wi = args.indexOf("--week");
  if (wi !== -1) {
    const w = args[wi + 1];
    if (!w || !WEEK_RE.test(w)) throw new Error("--week requires YYYY-Www");
    week = w;
    args.splice(wi, 2);
  }
  const src = args[0];
  const raw =
    !src || src === "-" ? readFileSync(0, "utf-8") : readFileSync(src, "utf-8");
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed))
    throw new Error("candidates JSON must be an array");
  const baseUrl = process.env.SHIPWRIGHT_TASK_STORE_URL;
  const token = process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
  if (!baseUrl || !token)
    throw new Error(
      "SHIPWRIGHT_TASK_STORE_URL and SHIPWRIGHT_TASK_STORE_TOKEN are required",
    );
  const opts = { baseUrl, token };
  const repos = parsed
    .map((c) => (c as { repo?: unknown })?.repo)
    .filter((r): r is string => typeof r === "string" && REPO_RE.test(r));
  const [covered, active] = await Promise.all([
    fetchCoveredRepos(repos, opts),
    fetchActiveTasks(opts),
  ]);
  const result = buildLearnDreamTasks(
    parsed as LearnDreamCandidate[],
    covered,
    active,
    week,
  );
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((e: unknown) => {
    process.stderr.write(`error: ${String(e)}\n`);
    process.exit(2);
  });
}
