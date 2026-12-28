/**
 * plugins/shipwright/scripts/duplication-tasks.ts
 *
 * Task builder for /duplication-fix. Turns each routed candidate into one task
 * chain: add-pattern (pattern file plus baseline) -> build -> coexist-1..N ->
 * eliminate, or add-pattern -> plan (`kind: prd`) on the plan route. Each task
 * depends on the one before it, has its own branch and has the id
 * `duplication-{fp8}-{repo-slug}-{YYYY-Www}-{step}`.
 *
 * The open-task cap (patrol-task-cap.ts) may file only the head of a chain, so
 * the builder also continues one: given the repo's `duplication-` tasks as
 * `existing`, it emits just the unfiled steps, from the plan recorded in the
 * filed tasks' `Chain input:` line, and nothing for a candidate already queued.
 *
 * Route rules enforced here: a candidate with no usable `proposedPattern`, or
 * with an open `question`, never runs as auto; its pattern task is created
 * blocked (`needs-review:`) and the dependency edges hold the rest.
 *
 * Exports: buildDuplicationTasks
 * CLI:     bun duplication-tasks.ts [input.json|-] [--week YYYY-Www]
 *                                   [--existing tasks.json]
 *          input is {"repo": "org/repo", "candidates": [...]} (file or stdin);
 *          --existing is the array of task-store tasks, as GET /tasks returns
 *          them. Prints the task array, continuations first, and notes skipped
 *          or continued chains on stderr. No network.
 *
 * The builder is pure and deterministic: same candidates + repo + week =>
 * same output.
 */
import { readFileSync } from "node:fs";
import { SystemClock } from "./clock.ts";
import { isoWeek } from "./entropy-baseline.ts";

export type DuplicationRoute = "auto" | "review" | "plan";

export interface DuplicationCandidate {
  fingerprint: string;
  description: string;
  /** Occurrences, `file:line - note`. */
  files: string[];
  proposedShape: string;
  /** The finding's `detail.proposed_pattern`, when the scan recorded one. */
  proposedPattern?: Record<string, unknown> | null;
  route: DuplicationRoute;
  /** What a human must answer before the chain may start. */
  question?: string | null;
  /** What the Build PR contains. */
  build?: string;
  /** Call sites per coexist PR. Required unless the route is plan. */
  coexist?: string[][];
  firstSeen?: string;
  lastSeen?: string;
}

/** A `duplication-` task already in the store. */
export interface ExistingTask {
  id: string;
  status: string;
  description?: string;
}

export interface DuplicationTask {
  id: string;
  title: string;
  source: "duplication-fix";
  originKind: "cron";
  originRef: "duplication-patrol";
  repo: string;
  branch: string;
  layer: "Shared";
  priority: "low";
  kind: "dev" | "prd";
  status: "pending" | "blocked";
  hitl: boolean;
  blockedReason?: string;
  dependencies: string[];
  acceptanceCriteria: string[];
  description: string;
}

interface Step {
  step: string;
  label: string;
  instructions: string;
  acceptanceCriteria: string[];
  kind?: "prd";
  blockedReason?: string;
}

type ProposedPattern = Record<string, unknown> & { id: string };

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WEEK_RE = /^\d{4}-W\d{2}$/;
const PATTERN_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const ROUTES: readonly string[] = ["auto", "review", "plan"];
const MAX_OCCURRENCES = 20;
const INPUT_LINE = "Chain input: ";
const CLOSED_STATUSES = new Set([
  "merged",
  "done",
  "deployed",
  "released",
  "cancelled",
]);

const text = (v: unknown) => typeof v === "string" && v.trim() !== "";
const list = (v: unknown) =>
  Array.isArray(v) && v.length > 0 && v.every((x) => text(x));

function validate(c: DuplicationCandidate): void {
  const hasBatches =
    Array.isArray(c.coexist) && c.coexist.length > 0 && c.coexist.every(list);
  // The plan route may omit batches, but any it passes must be well formed.
  const needsBatches = c.route !== "plan" || Boolean(c.coexist?.length);
  const bad = [
    !/[a-z0-9]/i.test(c.fingerprint ?? "") && "fingerprint",
    !text(c.description) && "description",
    !list(c.files) && "files",
    !text(c.proposedShape) && "proposedShape",
    !ROUTES.includes(c.route) && "route",
    needsBatches && !hasBatches && "coexist",
  ].filter(Boolean);
  if (bad.length)
    throw new Error(
      `candidate ${c.fingerprint || "(no fingerprint)"}: missing or invalid ${bad.join(", ")}`,
    );
}

/**
 * The proposal when it can carry a baseline (an `enforce` repo pattern), else
 * null. A custom `baseline` path is dropped so the default location is used.
 */
function usablePattern(p: DuplicationCandidate["proposedPattern"]) {
  const detector = p?.detector as { type?: unknown } | undefined;
  if (
    p?.kind !== "enforce" ||
    typeof p.id !== "string" ||
    !PATTERN_ID_RE.test(p.id) ||
    !text(detector?.type) ||
    !list(p.paths)
  )
    return null;
  const { baseline: _baseline, ...rest } = p;
  return rest as ProposedPattern;
}

function occurrences(files: string[]): string[] {
  const shown = files.slice(0, MAX_OCCURRENCES).map((f) => `- ${f}`);
  if (files.length > MAX_OCCURRENCES)
    shown.push(
      `(+${files.length - MAX_OCCURRENCES} more — re-run duplication-scan to see all)`,
    );
  return shown;
}

function steps(
  c: DuplicationCandidate,
  pattern: ProposedPattern | null,
  patternId: string,
  question: string | null,
): Step[] {
  const patternFile = `.shipwright/patterns/${patternId}.yml`;
  const baseline = `.shipwright/patterns/baselines/${patternId}.json`;
  const emptyBaseline = `${baseline} has "entries": [] (the file is kept)`;
  const shrink =
    "If this PR removes a baselined violation, run the shipwright plugin's `pattern-check.ts --repo . --update-baseline` and commit the smaller baseline in the same PR (stale entries fail the check).";
  const clean = `pattern-check reports no new or stale violations for ${patternId}`;

  const addPattern: Step = {
    step: "pattern",
    label: "add pattern",
    instructions: [
      "This step: add the pattern before any code moves.",
      pattern
        ? `1. Write ${patternFile} from the proposed pattern below. Keep the id "${patternId}": later tasks refer to it.\n${JSON.stringify(pattern, null, 2)}`
        : `1. Write ${patternFile}: a \`kind: enforce\` pattern with id "${patternId}" (schema: the shipwright plugin's references/patterns-schema.md), following the answer to the needs-review question.`,
      "2. Run the shipwright plugin's `pattern-check.ts --repo . --init-baseline --no-defaults`, so no baseline is created for a plugin default.",
      `3. Commit only ${patternFile} and ${baseline}. No code changes.`,
    ].join("\n"),
    acceptanceCriteria: [
      `${patternFile} is a kind: enforce pattern that pattern-check loads`,
      `${baseline} lists every non-canonical occurrence named in the finding (tighten the detector if it misses one)`,
      "Only the pattern file and its baseline are committed",
    ],
    ...(question
      ? {
          blockedReason: `needs-review: ${question} To reject, cancel every task in the chain (a cancelled dependency counts as satisfied, so cancelling only this one releases the next) and add a rule: duplication entry to .shipwright/suppressions.yml.`,
        }
      : {}),
  };

  if (c.route === "plan") {
    const plan: Step = {
      step: "plan",
      label: "plan migration",
      kind: "prd",
      instructions: [
        `Problem statement (draft): "${c.description}" is implemented in ${c.files.length} places instead of one. The pattern task adds ${patternId} and its baseline; the strangler-fig tasks cannot be written up front.`,
        "Run this through the shipwright prd or plan-session skill to produce the Build, Coexist and Eliminate tasks, one PR each, in that order.",
        `The Eliminate task is complete only when the baseline is empty: ${emptyBaseline}. Give it that acceptance criterion.`,
      ].join("\n"),
      acceptanceCriteria: [
        "Build, Coexist and Eliminate tasks are queued as separate PR-sized tasks with dependency edges",
        `The Eliminate task requires that ${emptyBaseline}`,
      ],
    };
    return [addPattern, plan];
  }

  const batches = c.coexist ?? [];
  return [
    addPattern,
    {
      step: "build",
      label: "build canonical",
      instructions: [
        "This step: land the canonical implementation in isolation, with tests. Change no call sites.",
        shrink,
      ].join("\n"),
      acceptanceCriteria: [
        "The canonical implementation exists with tests and no call site is changed",
        clean,
      ],
    },
    ...batches.map(
      (sites, i): Step => ({
        step: `coexist-${i + 1}`,
        label: `coexist ${i + 1}/${batches.length}`,
        instructions: [
          `This step migrates: ${sites.join("; ")}`,
          "Point only these call sites at the canonical implementation. The others stay as they are, and old and new must pass the same tests.",
          shrink,
        ].join("\n"),
        acceptanceCriteria: [
          `These call sites use the canonical implementation: ${sites.join("; ")}`,
          "Migrated and not-yet-migrated call sites pass the same tests",
          clean,
        ],
      }),
    ),
    {
      step: "eliminate",
      label: "eliminate old",
      instructions: [
        "This step: remove the old implementation(s), then run the shipwright plugin's `pattern-check.ts --repo . --update-baseline`.",
        "This task is complete only when the baseline is empty. If entries remain, migrate them first.",
      ].join("\n"),
      acceptanceCriteria: [
        emptyBaseline,
        `pattern-check reports no new, known or stale violations for ${patternId}`,
        "Tests pass with the old implementation(s) removed",
      ],
    },
  ];
}

const fp8Of = (fingerprint: string) =>
  fingerprint
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 8);

const slugOf = (repo: string) =>
  (repo.split("/").pop() as string).toLowerCase();

interface Chain {
  candidate: DuplicationCandidate;
  week: string;
  /** Step name to the id of the task already filed for it. */
  filed: Map<string, string>;
}

/** The plan the filed tasks carry, so later steps match the earlier ones. */
function recordedInput(tasks: ExistingTask[]): DuplicationCandidate | null {
  for (const t of tasks) {
    // The builder writes it last.
    const line = t.description
      ?.split("\n")
      .reverse()
      .find((l) => l.startsWith(INPUT_LINE));
    if (!line) continue;
    try {
      return JSON.parse(line.slice(INPUT_LINE.length));
    } catch {
      // An edited line is ignored; another task may still carry it.
    }
  }
  return null;
}

/**
 * What to build for a candidate: the rest of a partly filed chain, a new chain,
 * or null when it is already queued.
 */
function planChain(
  c: DuplicationCandidate,
  repo: string,
  week: string,
  existing: ExistingTask[],
): Chain | null {
  validate(c);
  const prefix = `duplication-${fp8Of(c.fingerprint)}-${slugOf(repo)}-`;
  const mine = existing.filter((t) => t.id.startsWith(prefix));
  const filed = mine.flatMap((task) => {
    const m = /^(\d{4}-W\d{2})-(.+)$/.exec(task.id.slice(prefix.length));
    return m ? [{ task, week: m[1], step: m[2] }] : [];
  });
  const latest = filed
    .map((f) => f.week)
    .sort()
    .at(-1);
  const chain = filed.filter((f) => f.week === latest);
  const complete = chain.some(
    (f) => f.step === "eliminate" || f.step === "plan",
  );
  // All cancelled means rejected, so there is nothing to continue.
  if (!complete && chain.some((f) => f.task.status !== "cancelled"))
    return {
      candidate: recordedInput(chain.map((f) => f.task)) ?? c,
      week: latest as string,
      filed: new Map(chain.map((f) => [f.step, f.task.id])),
    };

  const open = (t: ExistingTask) => !CLOSED_STATUSES.has(t.status);
  const queued =
    mine.some(open) ||
    existing.some((t) => open(t) && t.description?.includes(c.fingerprint));
  return queued ? null : { candidate: c, week, filed: new Map() };
}

function buildChain(
  { candidate: c, week, filed }: Chain,
  repo: string,
): DuplicationTask[] {
  validate(c);
  const fp8 = fp8Of(c.fingerprint);
  const slug = slugOf(repo);
  const pattern = usablePattern(c.proposedPattern);
  const patternId = pattern?.id ?? `dup-${fp8}`;
  const asked = c.question?.trim();
  const needsReview = c.route === "review" || !pattern || Boolean(asked);
  const question = needsReview
    ? asked ||
      (pattern
        ? "Which canonical shape should the migration use, and are the listed occurrences right?"
        : "The finding has no valid proposed_pattern: which detector, canonical home and paths should enforce this rule?")
    : null;
  const route =
    c.route === "plan" ? "plan" : needsReview ? "review" : ("auto" as const);

  const context = [
    `Duplication patrol finding: ${c.fingerprint} — ${c.description}`,
    "",
    `Occurrences (${c.files.length} total):`,
    ...occurrences(c.files),
    "",
    "Proposed canonical shape:",
    c.proposedShape.trim(),
    "",
    "Strangler-fig chain (separate PRs, do not bundle):",
    `0. Pattern — add ${patternId} and its baseline`,
    `1. Build — ${c.build?.trim() || "the canonical implementation, no call sites changed"}`,
    `2. Coexist — ${c.coexist?.length ? c.coexist.map((b) => b.join("; ")).join(" | ") : "one PR per call site or small batch"}`,
    "3. Eliminate — remove the old implementation(s); complete only when the baseline is empty",
    "",
    `Fingerprint: ${c.fingerprint} | First seen: ${c.firstSeen ?? "unknown"} | Last seen: ${c.lastSeen ?? "unknown"} | Route: ${route}`,
    // The pattern as used: a custom baseline path was dropped above.
    `${INPUT_LINE}${JSON.stringify({ ...c, proposedPattern: pattern })}`,
  ].join("\n");

  let previous: string | undefined;
  return steps(c, pattern, patternId, question).flatMap((s) => {
    const done = filed.get(s.step);
    if (done) {
      previous = done;
      return [];
    }
    const id = `duplication-${fp8}-${slug}-${week}-${s.step}`;
    const task: DuplicationTask = {
      id,
      title: `Duplication: ${c.description} (${s.label})`,
      source: "duplication-fix",
      originKind: "cron",
      originRef: "duplication-patrol",
      repo,
      branch: `fix/${id.toLowerCase()}`,
      layer: "Shared",
      priority: "low",
      kind: s.kind ?? "dev",
      status: s.blockedReason ? "blocked" : "pending",
      hitl: s.kind === "prd",
      ...(s.blockedReason ? { blockedReason: s.blockedReason } : {}),
      dependencies: previous ? [previous] : [],
      acceptanceCriteria: s.acceptanceCriteria,
      description: `${s.instructions}\n\n${context}`,
    };
    previous = id;
    return [task];
  });
}

export function buildDuplicationTasks(
  candidates: DuplicationCandidate[],
  repo: string,
  week: string,
  existing: ExistingTask[] = [],
  note: (message: string) => void = () => {},
): DuplicationTask[] {
  if (!REPO_RE.test(repo)) throw new Error(`repo must be org/repo: ${repo}`);
  const chains = candidates.flatMap((c) => {
    const chain = planChain(c, repo, week, existing);
    if (!chain) note(`Skipping ${c.fingerprint} — task already active`);
    else if (chain.filed.size)
      note(
        `Continuing ${c.fingerprint}: ${chain.filed.size} steps already filed`,
      );
    return chain ? [chain] : [];
  });
  // Finish what was started before starting something new.
  return chains
    .sort((a, b) => Number(b.filed.size > 0) - Number(a.filed.size > 0))
    .flatMap((chain) => buildChain(chain, repo));
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

function main(argv: string[]): void {
  const args = [...argv];
  let week = isoWeek(SystemClock().now());
  const wi = args.indexOf("--week");
  if (wi !== -1) {
    const w = args[wi + 1];
    if (!w || !WEEK_RE.test(w)) throw new Error("--week requires YYYY-Www");
    week = w;
    args.splice(wi, 2);
  }
  let existing: ExistingTask[] = [];
  const ei = args.indexOf("--existing");
  if (ei !== -1) {
    const path = args[ei + 1];
    if (!path) throw new Error("--existing requires a file");
    existing = JSON.parse(readFileSync(path, "utf-8"));
    if (!Array.isArray(existing))
      throw new Error("--existing must hold a JSON array of tasks");
    args.splice(ei, 2);
  }
  const src = args[0];
  const input = JSON.parse(
    readFileSync(!src || src === "-" ? 0 : src, "utf-8"),
  ) as { repo?: string; candidates?: DuplicationCandidate[] };
  if (!Array.isArray(input.candidates))
    throw new Error("input.candidates must be an array");
  const tasks = buildDuplicationTasks(
    input.candidates,
    input.repo ?? "",
    week,
    existing,
    (m) => process.stderr.write(`${m}\n`),
  );
  process.stdout.write(`${JSON.stringify(tasks, null, 2)}\n`);
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`error: ${String(e)}\n`);
    process.exit(2);
  }
}
