/**
 * plugins/shipwright/scripts/duplication-tasks.ts
 *
 * Task builder for /duplication-fix. Turns each routed candidate into tasks:
 * - `size: "small"`: one `fix` task whose PR adds the shared helper, moves every
 *   call site and removes the old copies.
 * - large (the default): a chain build -> coexist-1..N -> eliminate, or one
 *   `plan` (`kind: prd`) task on the plan route.
 * Each task depends on the one before it, has its own branch and has the id
 * `duplication-{fp8}-{repo-slug}-{YYYY-Www}-{step}`. A usable `proposedPattern`
 * is optional and is added by the final PR, only once the violations are gone.
 *
 * The open-task cap (patrol-task-cap.ts) may file only the head of a chain, so
 * the builder also continues one: given the repo's `duplication-` tasks as
 * `existing`, it emits just the unfiled steps, from the plan recorded in the
 * filed tasks' `Chain input:` line, and nothing for a candidate already queued.
 * A chain with a filed `pattern` step has the pattern-first shape (pattern ->
 * build -> coexist -> eliminate, or pattern -> plan) and is continued in it.
 *
 * Every task carries what references/patrol-task-standard.md asks. The builder
 * scores each step and drafts defaults; the skill may pass its own `evidence`,
 * `risk`, `recommendation` and `patternRules`. A `false alarm` or `rule
 * weakness` verdict becomes one blocked `exempt` task and never a fix.
 *
 * Route rules enforced here: a candidate with an open `question`, or routed to
 * review, has its first task created blocked (`needs-review:`) and the
 * dependency edges hold the rest.
 *
 * The task store rejects a description over 50,000 characters, and one such
 * task rejects its whole bulk call. Long lists are therefore shortened, and a
 * candidate that still cannot fit is skipped with a note.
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
import { type Model, modelFor } from "./check-helpers.ts";
import { SystemClock } from "./clock.ts";
import { isoWeek } from "./entropy-baseline.ts";

export type DuplicationRoute = "auto" | "review" | "plan";

export type Verdict = "real debt" | "false alarm" | "rule weakness";

export interface DuplicationCandidate {
  fingerprint: string;
  description: string;
  /** Occurrences, `file:line - note`. */
  files: string[];
  /** Total occurrences, when `files` was shortened in a recorded input. */
  fileCount?: number;
  proposedShape: string;
  /** The finding's `detail.proposed_pattern`, when the scan recorded one. */
  proposedPattern?: Record<string, unknown> | null;
  route: DuplicationRoute;
  /** What a human must answer before the chain may start. */
  question?: string | null;
  /** Omitted means large. A small fix is one task. */
  size?: "small" | "large";
  /** Name and home of the shared helper. Required when the size is small. */
  helper?: string;
  /** What the Build PR contains. */
  build?: string;
  /**
   * Every non-canonical call site, batched per coexist PR. Required unless the
   * route is plan.
   */
  coexist?: string[][];
  firstSeen?: string;
  lastSeen?: string;
  /** Omitted means real debt. */
  verdict?: Verdict;
  /** What was read and showed, with callers. Required unless real debt. */
  evidence?: string;
  risk?: string;
  /** "<what> because <why>", for a task a person gets. */
  recommendation?: string;
  /** The rule change proposed for a `rule weakness`. */
  proposedChange?: string;
  /** Repo pattern rules that apply, added to every task's criteria. */
  patternRules?: string[];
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
  reasonCode?: "needs_review";
  dependencies: string[];
  acceptanceCriteria: string[];
  complexity: number;
  model: Model;
  description: string;
}

interface Step {
  step: string;
  label: string;
  instructions: string;
  acceptanceCriteria: string[];
  kind?: "prd";
  blockedReason?: string;
  reasonCode?: "needs_review";
  complexity: 1 | 2 | 3 | 4 | 5;
}

/** The fields of a step or task blocked for a person's review. */
const reviewBlock = (blockedReason: string) => ({
  blockedReason,
  reasonCode: "needs_review" as const,
});

type ProposedPattern = Record<string, unknown> & { id: string };

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WEEK_RE = /^\d{4}-W\d{2}$/;
const PATTERN_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const ROUTES: readonly string[] = ["auto", "review", "plan"];
const SIZES: readonly string[] = ["small", "large"];
const VERDICTS: readonly string[] = [
  "real debt",
  "false alarm",
  "rule weakness",
];
const MAX_OCCURRENCES = 20;
const INPUT_LINE = "Chain input: ";
/** Mirrors MAX_TASK_DESCRIPTION_CHARS in task-store/src/task-size.ts. */
const MAX_DESCRIPTION_CHARS = 50_000;
const MAX_COEXIST_LINE_CHARS = 2_000;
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

/** Judged as something other than debt: the task proposes an exemption. */
const isExemption = (c: DuplicationCandidate) =>
  c.verdict != null && c.verdict !== "real debt";

/** One line, so drafted text cannot pose as a `Chain input:` line. */
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const noStop = (s: string) => oneLine(s).replace(/\.+$/, "");

/** Files a set of `file:line` sites spans, as a complexity score. */
function sitesComplexity(sites: string[]): 2 | 3 | 4 {
  const files = new Set(sites.map((s) => s.split(":")[0])).size;
  return files <= 2 ? 2 : files <= 4 ? 3 : 4;
}

function validate(c: DuplicationCandidate): void {
  const hasBatches =
    Array.isArray(c.coexist) && c.coexist.length > 0 && c.coexist.every(list);
  // The plan route may omit batches, but any it passes must be well formed.
  const needsBatches =
    (c.route !== "plan" && !isExemption(c)) || Boolean(c.coexist?.length);
  const bad = [
    !/[a-z0-9]/i.test(c.fingerprint ?? "") && "fingerprint",
    !text(c.description) && "description",
    !list(c.files) && "files",
    !text(c.proposedShape) && "proposedShape",
    !ROUTES.includes(c.route) && "route",
    needsBatches && !hasBatches && "coexist",
    // One PR cannot also be a migration that needs planning.
    ((c.size != null && !SIZES.includes(c.size)) ||
      (c.size === "small" && c.route === "plan")) &&
      "size",
    c.size === "small" && !isExemption(c) && !text(c.helper) && "helper",
    c.verdict != null && !VERDICTS.includes(c.verdict) && "verdict",
    isExemption(c) && !text(c.evidence) && "evidence",
    c.recommendation != null &&
      !/\S\s+because\s+\S/.test(c.recommendation) &&
      "recommendation",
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

const totalFiles = (c: DuplicationCandidate) => c.fileCount ?? c.files.length;

function occurrences(c: DuplicationCandidate): string[] {
  const shown = c.files.slice(0, MAX_OCCURRENCES).map((f) => `- ${f}`);
  if (totalFiles(c) > MAX_OCCURRENCES)
    shown.push(
      `(+${totalFiles(c) - MAX_OCCURRENCES} more — re-run duplication-scan to see all)`,
    );
  return shown;
}

/** Every batch, or only their size when the steps and input carry them. */
function coexistLine(batches: string[][] | undefined): string {
  if (!batches?.length) return "one PR per call site or small batch";
  const all = batches.map((b) => b.join("; ")).join(" | ");
  return all.length <= MAX_COEXIST_LINE_CHARS
    ? all
    : `${batches.length} PRs covering ${batches.flat().length} call sites, listed in each step`;
}

/** The candidate as later steps need it: the file list is only an example. */
function recordable(c: DuplicationCandidate): DuplicationCandidate {
  return c.files.length > MAX_OCCURRENCES
    ? {
        ...c,
        files: c.files.slice(0, MAX_OCCURRENCES),
        fileCount: totalFiles(c),
      }
    : c;
}

const TEST_BUILD =
  "Test decision: tests are added for the canonical implementation at the repo's matching layer; no test is retired";
const TEST_COEXIST =
  "Test decision: the tests covering the migrated call sites pass unchanged, and a call site with none gets one; no test is retired";
const TEST_ELIMINATE =
  "Test decision: a test of a removed copy is retired only when a test of the canonical implementation covers the same behaviour, and the PR lists each with why";
const TEST_PLAN =
  "Test decision: this planning task changes no tests; each queued task states its own test decision";
const CALLERS =
  "Every use of each removed copy, indirect ones included, is searched again and the result is recorded in the PR";

/** A false alarm or weak rule: propose the exemption for a person to decide. */
function exemptStep(c: DuplicationCandidate): Step {
  const entry = [
    "suppressions:",
    "  - rule: duplication",
    `    match: { pattern: ${JSON.stringify(oneLine(c.description))} }`,
    "    status: false_positive",
    `    reason: ${JSON.stringify(oneLine(c.evidence as string))}`,
    "    addedBy: <the person who approves>",
    "    date: <the day it is added, YYYY-MM-DD>",
  ].join("\n");
  return {
    complexity: 1,
    step: "exempt",
    label: "propose exemption",
    instructions: [
      `This step: record that this finding is a ${c.verdict} and change no code.`,
      "Add this entry under `suppressions:` in .shipwright/suppressions.yml (schema: the shipwright plugin's references/suppressions-schema.md). It never expires, and stops duplication-fix filing this pattern again:",
      "```yaml",
      entry,
      "```",
      ...(c.proposedChange
        ? [`Proposed rule change: ${oneLine(c.proposedChange)}`]
        : []),
    ].join("\n"),
    acceptanceCriteria: [
      ".shipwright/suppressions.yml gains exactly the entry in the description and nothing else changes",
      "The file passes the shipwright plugin's suppressions.ts check",
      "Test decision: no test changes, only a config entry; no test is retired",
    ],
    ...reviewBlock(
      `needs-review: Is "${oneLine(c.description)}" a ${c.verdict}? If so, unblock to record the exemption. Recommendation: ${noStop(c.recommendation ?? "unblock because the evidence in the description shows these copies should stay apart")}. To reject, cancel this task.`,
    ),
  };
}

/** The pattern-first shape, for chains that already have a `pattern` task. */
function patternFirstSteps(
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
    complexity: 3,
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
      "Test decision: no test changes, only a pattern file and its baseline; pattern-check is the check; no test is retired",
    ],
    ...(question
      ? {
          ...reviewBlock(
            `needs-review: ${question} To reject, cancel every task in the chain (a cancelled dependency counts as satisfied, so cancelling only this one releases the next) and add a rule: duplication entry to .shipwright/suppressions.yml.`,
          ),
        }
      : {}),
  };

  if (c.route === "plan") {
    const plan: Step = {
      complexity: 5,
      step: "plan",
      label: "plan migration",
      kind: "prd",
      instructions: [
        `Problem statement (draft): "${c.description}" is implemented in ${totalFiles(c)} places instead of one. The pattern task adds ${patternId} and its baseline; the strangler-fig tasks cannot be written up front.`,
        "Run this through the shipwright prd or plan-session skill to produce the Build, Coexist and Eliminate tasks, one PR each, in that order.",
        `The Eliminate task is complete only when the baseline is empty: ${emptyBaseline}. Give it that acceptance criterion.`,
      ].join("\n"),
      acceptanceCriteria: [
        "Build, Coexist and Eliminate tasks are queued as separate PR-sized tasks with dependency edges",
        `The Eliminate task requires that ${emptyBaseline}`,
        TEST_PLAN,
      ],
    };
    return [addPattern, plan];
  }

  const batches = c.coexist ?? [];
  return [
    addPattern,
    {
      complexity: 3,
      step: "build",
      label: "build canonical",
      instructions: [
        "This step: land the canonical implementation in isolation, with tests. Change no call sites.",
        shrink,
      ].join("\n"),
      acceptanceCriteria: [
        "The canonical implementation exists with tests and no call site is changed",
        clean,
        TEST_BUILD,
      ],
    },
    ...batches.map(
      (sites, i): Step => ({
        complexity: sitesComplexity(sites),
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
          TEST_COEXIST,
        ],
      }),
    ),
    {
      complexity: 2,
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
        CALLERS,
        TEST_ELIMINATE,
      ],
    },
  ];
}

const REJECT_SUPPRESS =
  "add a rule: duplication entry to .shipwright/suppressions.yml.";

function recommendationFor(c: DuplicationCandidate): string {
  const fallback =
    c.route === "plan"
      ? "plan the Build, Coexist and Eliminate tasks because they cannot be written up front"
      : "unblock to use the proposed canonical shape because it was drafted from the listed copies";
  return `Recommendation: ${noStop(c.recommendation ?? fallback)}.`;
}

/** A small fix is one task; a large one is a chain, or a plan task. */
function steps(
  c: DuplicationCandidate,
  pattern: ProposedPattern | null,
  question: string | null,
): Step[] {
  const file = `.shipwright/patterns/${pattern?.id}.yml`;
  const baseline = `.shipwright/patterns/baselines/${pattern?.id}.json`;
  const patternSteps = pattern
    ? [
        "Last, once every violation is gone, add the pattern that keeps it that way:",
        `1. Write ${file} from the proposed pattern below. Keep the id "${pattern.id}".\n${JSON.stringify(pattern, null, 2)}`,
        `2. Prove the detector works on the old code, since one that matches nothing also gives an empty baseline. Check out the commit from before any call site moved (one PR: \`git merge-base origin/main HEAD\`; a chain: the parent of the first Coexist PR's merge commit) with \`git worktree add --detach <tmp> <commit>\`, copy ${file} into it and run \`pattern-check.ts --repo <tmp> --no-defaults\` there. Exit code 1 is expected: \`new\` for ${pattern.id} must list every call site this fix moves (lines may have shifted). Then remove the worktree.`,
        `3. Run the shipwright plugin's \`pattern-check.ts --repo . --init-baseline --no-defaults\`. Commit no baseline it creates for another pattern.`,
        `4. Keep the pattern only if step 2 listed every call site, ${baseline} has "entries": [] and the detector matches no unrelated code. Otherwise leave the pattern out (commit neither file) and say why in the PR body.`,
      ]
    : [];
  const patternCriterion = pattern
    ? `Either ${file} is committed with ${baseline} having "entries": [], matches only this duplication and was shown to flag every moved call site in the code from before the first one moved, or the pattern is left out and the PR body says why`
    : null;
  const final = (instructions: string[], criteria: string[]) => ({
    instructions: [...instructions, ...patternSteps].join("\n"),
    acceptanceCriteria: patternCriterion
      ? [...criteria, patternCriterion]
      : criteria,
  });
  // Only the first task is blocked; the dependency edges hold any others.
  const blocked = (single: boolean) =>
    question
      ? reviewBlock(
          `needs-review: ${question} ${recommendationFor(c)} To reject, ${
            single
              ? "cancel this task"
              : "cancel every task in the chain (a cancelled dependency counts as satisfied, so cancelling only this one releases the next)"
          } and ${REJECT_SUPPRESS}`,
        )
      : {};

  if (c.size === "small") {
    const sites = (c.coexist ?? []).flat();
    return [
      {
        // A new shared helper is one tier above the files it touches.
        complexity: sitesComplexity(sites) === 4 ? 4 : 3,
        step: "fix",
        label: "fix",
        ...final(
          [
            "This step: fix the duplication in one PR.",
            `1. Add the shared helper ${c.helper}, with tests.`,
            "2. Move every call site to it:",
            ...sites.map((site) => `- ${site}`),
            "3. Remove the old copies.",
          ],
          [
            `The shared helper ${c.helper} exists with tests`,
            `Every one of these call sites uses it: ${sites.join("; ")}`,
            "The old copies are removed and tests pass",
            CALLERS,
            "Test decision: tests are added for the shared helper, the call sites' tests pass unchanged, and a test of a removed copy is retired only when the helper's tests cover it, with why in the PR",
          ],
        ),
        ...blocked(true),
      },
    ];
  }

  if (c.route === "plan") {
    return [
      {
        complexity: 5,
        step: "plan",
        label: "plan migration",
        kind: "prd",
        instructions: [
          `Problem statement (draft): "${c.description}" is implemented in ${totalFiles(c)} places instead of one. The strangler-fig tasks cannot be written up front.`,
          "Run this through the shipwright prd or plan-session skill to produce the Build, Coexist and Eliminate tasks, one PR each, in that order.",
          ...(pattern
            ? [
                "Give the last task the step below and its acceptance criterion.",
                ...patternSteps,
              ]
            : []),
        ].join("\n"),
        acceptanceCriteria: [
          "Build, Coexist and Eliminate tasks are queued as separate PR-sized tasks with dependency edges",
          ...(patternCriterion
            ? [`The last task carries this criterion: ${patternCriterion}`]
            : []),
          TEST_PLAN,
        ],
        ...blocked(true),
      },
    ];
  }

  const batches = c.coexist ?? [];
  return [
    {
      complexity: 3,
      step: "build",
      label: "build canonical",
      instructions:
        "This step: land the canonical implementation in isolation, with tests. Change no call sites.",
      acceptanceCriteria: [
        "The canonical implementation exists with tests and no call site is changed",
        TEST_BUILD,
      ],
      ...blocked(false),
    },
    ...batches.map(
      (sites, i): Step => ({
        complexity: sitesComplexity(sites),
        step: `coexist-${i + 1}`,
        label: `coexist ${i + 1}/${batches.length}`,
        instructions: [
          `This step migrates: ${sites.join("; ")}`,
          "Point only these call sites at the canonical implementation. The others stay as they are, and old and new must pass the same tests.",
        ].join("\n"),
        acceptanceCriteria: [
          `These call sites use the canonical implementation: ${sites.join("; ")}`,
          "Migrated and not-yet-migrated call sites pass the same tests",
          TEST_COEXIST,
        ],
      }),
    ),
    {
      // Writing and proving the pattern is more than a removal.
      complexity: pattern ? 3 : 2,
      step: "eliminate",
      label: "eliminate old",
      ...final(
        [
          "This step: remove the old implementation(s). If a call site still uses one, migrate it first.",
        ],
        [
          "The old implementation(s) are removed and every call site uses the canonical one",
          "Tests pass with the old implementation(s) removed",
          CALLERS,
          TEST_ELIMINATE,
        ],
      ),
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
  const complete = chain.some((f) =>
    ["fix", "eliminate", "plan", "exempt"].includes(f.step),
  );
  // All cancelled means rejected, so there is nothing to continue.
  if (!complete && chain.some((f) => f.task.status !== "cancelled")) {
    const input = recordedInput(chain.map((f) => f.task)) ?? c;
    return {
      // A chain is under way, so a redraft cannot turn it into one task.
      candidate: input.size === "small" ? { ...input, size: "large" } : input,
      week: latest as string,
      filed: new Map(chain.map((f) => [f.step, f.task.id])),
    };
  }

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
  const patternFirst = filed.has("pattern");
  const patternId = pattern?.id ?? `dup-${fp8}`;
  const asked = c.question?.trim();
  const needsReview =
    c.route === "review" || Boolean(asked) || (patternFirst && !pattern);
  const question = needsReview
    ? asked ||
      (patternFirst && !pattern
        ? "The finding has no valid proposed_pattern: which detector, canonical home and paths should enforce this rule?"
        : `Which canonical shape should the ${patternFirst ? "migration" : "fix"} use, and are the listed occurrences right?`)
    : null;
  const exempt = isExemption(c) && filed.size === 0;
  const route = exempt
    ? "review"
    : c.route === "plan"
      ? "plan"
      : needsReview
        ? "review"
        : ("auto" as const);
  const planned = exempt
    ? [exemptStep(c)]
    : patternFirst
      ? patternFirstSteps(c, pattern, patternId, question)
      : steps(c, pattern, question);
  // The pattern-first shape predates the recommendation in blockedReason.
  const reasoned = planned.map((s) =>
    patternFirst && s.blockedReason
      ? { ...s, ...reviewBlock(`${s.blockedReason} ${recommendationFor(c)}`) }
      : s,
  );
  const evidence = text(c.evidence)
    ? oneLine(c.evidence as string)
    : `duplication-scan listed ${totalFiles(c)} copies (see Occurrences), rechecked before filing, starting at ${oneLine(c.files[0])}`;
  const risk = text(c.risk)
    ? oneLine(c.risk as string)
    : "changing it can alter behaviour where the copies differ; leaving it means a fix made in one copy is missed in the others";

  const context = (recommendation: string[]) =>
    [
      `Duplication patrol finding: ${c.fingerprint} — ${c.description}`,
      "",
      `Occurrences (${totalFiles(c)} total):`,
      ...occurrences(c),
      "",
      "Proposed canonical shape:",
      c.proposedShape.trim(),
      "",
      ...(exempt
        ? ["No code change: an exemption is proposed."]
        : c.size === "small" && !patternFirst
          ? [
              "Small fix (one PR):",
              `Add ${c.helper}, move every call site to it and remove the old copies.`,
            ]
          : [
              "Strangler-fig chain (separate PRs, do not bundle):",
              ...(patternFirst
                ? [`0. Pattern — add ${patternId} and its baseline`]
                : []),
              `1. Build — ${c.build?.trim() || "the canonical implementation, no call sites changed"}`,
              `2. Coexist — ${coexistLine(c.coexist)}`,
              `3. Eliminate — remove the old implementation(s)${patternFirst ? "; complete only when the baseline is empty" : ""}`,
            ]),
      "",
      `Verdict: ${c.verdict ?? "real debt"}`,
      `Evidence: ${evidence}`,
      `Risk: ${risk}`,
      ...recommendation,
      "",
      `Fingerprint: ${c.fingerprint} | First seen: ${c.firstSeen ?? "unknown"} | Last seen: ${c.lastSeen ?? "unknown"} | Route: ${route}`,
      // The pattern as used: a custom baseline path was dropped above.
      `${INPUT_LINE}${JSON.stringify({ ...recordable(c), proposedPattern: pattern })}`,
    ].join("\n");

  let previous: string | undefined;
  return reasoned.flatMap((s) => {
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
      ...(s.blockedReason ? reviewBlock(s.blockedReason) : {}),
      dependencies: previous ? [previous] : [],
      acceptanceCriteria: [
        ...s.acceptanceCriteria,
        // A blank rule would be a blank criterion, which the cap does not file.
        ...(c.patternRules ?? []).map(oneLine).filter(Boolean),
      ],
      complexity: s.complexity,
      model: modelFor(s.complexity),
      // A blocked task carries its recommendation in blockedReason instead.
      description: `${s.instructions}\n\n${context(
        s.kind === "prd" && !s.blockedReason ? [recommendationFor(c)] : [],
      )}`,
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
    .flatMap((chain) => {
      const tasks = buildChain(chain, repo);
      if (tasks.every((t) => t.description.length <= MAX_DESCRIPTION_CHARS))
        return tasks;
      note(
        `Skipping ${chain.candidate.fingerprint} — a task description would be over ${MAX_DESCRIPTION_CHARS} characters; split the finding`,
      );
      return [];
    });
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
