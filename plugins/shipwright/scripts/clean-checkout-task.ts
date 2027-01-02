#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/clean-checkout-task.ts
 *
 * Builds the task test-readiness files when the documented install + test
 * command fails in a fresh checkout. It only reads the task store: the skill
 * passes the output through patrol-task-cap.ts and posts what that selects.
 *
 *   bun clean-checkout-task.ts --repo org/repo --result in.json --out tasks.json
 *                              [--account-id ID]
 *
 * --result: { passed: true|false|null, command, exitCode, output, judgment? }.
 * A `passed` that is not a boolean means unmeasured. `judgment` is required when
 * passed is false: { verdict, route, evidence, risk, complexity,
 * recommendation?, question?, testDecision?, acceptanceCriteria? }.
 *
 * --out receives a JSON array of zero or one task. stdout is
 * { candidate, reason, openId?, error? }, where reason says why there is no
 * task: passed | unmeasured | already-open | store-unreadable.
 *
 * One task at a time: nothing is built while the repo has an unfinished
 * clean-checkout task, or when that cannot be read.
 *
 * The command, output and judgment text are redacted before they go in a task.
 *
 * Exit 2 on a usage or input error (nothing is written).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isAgentToken } from "./account-id.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { SECRET_PATTERN } from "./open-docs-pr.ts";
import {
  OPEN_STATUSES,
  readRepoTasks,
  type StoreError,
  type StoreTask,
} from "./patrol-task-cap.ts";

const VERDICTS = ["real debt", "false alarm", "rule weakness"] as const;
const ROUTES = ["auto", "review", "plan"] as const;

export interface Judgment {
  verdict: (typeof VERDICTS)[number];
  route: (typeof ROUTES)[number];
  evidence: string;
  risk: string;
  complexity: number;
  recommendation?: string;
  question?: string;
  testDecision?: string;
  acceptanceCriteria?: string[];
}

export interface CleanCheckoutResult {
  passed?: unknown;
  command?: string;
  exitCode?: number;
  output?: string;
  judgment?: Judgment;
}

export interface CleanCheckoutTask {
  id: string;
  title: string;
  source: "clean-checkout";
  originKind: "cron";
  originRef: "test-readiness";
  repo: string;
  branch?: string;
  layer: "Shared";
  priority: "low";
  kind: "dev" | "prd";
  status: "pending" | "blocked";
  hitl: boolean;
  blockedReason?: string;
  reasonCode?: "needs_review";
  complexity: number;
  model: "haiku" | "sonnet" | "opus";
  acceptanceCriteria: string[];
  description: string;
}

/** How much of the end of the output is redacted, then kept in the task. */
const SCAN_CHARS = 40_000;
const TAIL_CHARS = 4_000;
const MAX_COMMAND_CHARS = 300;
const MAX_TEXT_CHARS = 2_000;
const MAX_EXTRA_CRITERIA = 20;

const DEFAULT_TEST_DECISION =
  "add or update a test at the layer of the root cause (unit for pure logic, integration for setup or dependency behaviour) that fails before the fix, because the failure reached the default branch unnoticed; if only the documented command or setup changes, no test changes, because the clean-checkout run is the check. No test is retired to make the command pass.";

// ─── Redaction ────────────────────────────────────────────────────────────────

const REDACTED = "[REDACTED]";
// Quantifiers are bounded so long unbroken output cannot backtrack badly.
const REDACTIONS: [RegExp, string][] = [
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    REDACTED,
  ],
  // An end with no start: the start was cut off, so drop everything before it.
  [/^[\s\S]*-----END [A-Z ]*PRIVATE KEY-----/g, REDACTED],
  [new RegExp(SECRET_PATTERN.source, "g"), REDACTED],
  [/\b(?:github_pat_|sk-)[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}/g, REDACTED],
  // Credentials in a URL.
  [/(\b[a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/]{1,500}@/gi, `$1${REDACTED}@`],
  [/\b(Bearer|Basic)[ \t]+[\w.~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [/(--(?:token|password|secret|api-key)[ =])\S+/gi, `$1${REDACTED}`],
  // NAME=value, NAME: value and "name": "value".
  [
    /(\b[\w.-]{0,60}(?:key|token|secret|password|passwd)[\w.-]{0,60}["']?[ \t]*[=:][ \t]*)(?!\[REDACTED\])(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&"']+)/gi,
    `$1${REDACTED}`,
  ],
];

export function redactSecrets(text: string): string {
  return REDACTIONS.reduce((t, [re, to]) => t.replace(re, to), text);
}

/** Terminal colour codes and other control characters. */
const CONTROL =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them
  /\u001b\[[0-9;?]*[A-Za-z]|[\u0000-\u0008\u000b-\u001f\u007f]/g;

const clean = (text: string) => redactSecrets(text.replace(CONTROL, ""));

/** Redacted, on one line and bounded, so it cannot forge another task line. */
const oneLine = (text: string, max = MAX_TEXT_CHARS) =>
  clean(text).replace(/\s+/g, " ").trim().slice(0, max);

/** A code fence longer than any backtick run inside it. */
function fenced(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const fence = "`".repeat(runs.reduce((n, r) => Math.max(n, r.length + 1), 3));
  return `${fence}text\n${text}\n${fence}`;
}

// ─── Task ─────────────────────────────────────────────────────────────────────

/** The plan-session complexity-and-model table. */
export function modelForComplexity(
  complexity: number,
): "haiku" | "sonnet" | "opus" {
  if (complexity <= 2) return "haiku";
  return complexity <= 4 ? "sonnet" : "opus";
}

function idPrefix(repo: string): string {
  const [owner, name] = repo
    .toLowerCase()
    .split("/")
    .map((part) => part.replace(/[^a-z0-9._-]/g, "-"));
  return `clean-checkout-${owner}-${name}-`;
}

/** An unfinished clean-checkout task for exactly this repo. */
export function findOpenCleanCheckoutTask(
  tasks: Pick<StoreTask, "id" | "status">[],
  repo: string,
): Pick<StoreTask, "id" | "status"> | undefined {
  const prefix = idPrefix(repo);
  return tasks.find(
    (t) =>
      OPEN_STATUSES.has(t.status) &&
      t.id.startsWith(prefix) &&
      /^\d{8}$/.test(t.id.slice(prefix.length)),
  );
}

const filled = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "";

/** Throws unless a failed result can be turned into a task. */
export function buildCleanCheckoutTask(
  result: CleanCheckoutResult,
  repo: string,
  clock: Clock,
): CleanCheckoutTask {
  const { command, exitCode, output, judgment: j } = result;
  if (!filled(command)) throw new Error("a failed result needs a command");
  if (!Number.isInteger(exitCode) || exitCode === 0)
    throw new Error(
      "a failed result needs a non-zero integer exitCode; a command that timed out or never ran is unmeasured",
    );
  if (!j) throw new Error("a failed result needs a judgment");
  if (!VERDICTS.includes(j.verdict))
    throw new Error(`judgment.verdict must be one of: ${VERDICTS.join(", ")}`);
  if (!ROUTES.includes(j.route))
    throw new Error(`judgment.route must be one of: ${ROUTES.join(", ")}`);
  if (!filled(j.evidence) || !filled(j.risk))
    throw new Error("judgment.evidence and judgment.risk are required");
  if (!Number.isInteger(j.complexity) || j.complexity < 1 || j.complexity > 5)
    throw new Error("judgment.complexity must be an integer from 1 to 5");

  // A case that is not real debt is for a person to decide.
  const route =
    j.route === "auto" && j.verdict !== "real debt" ? "review" : j.route;
  let recommendation = "";
  if (route !== "auto") {
    if (!filled(j.recommendation) || !/\bbecause\b/i.test(j.recommendation))
      throw new Error(
        `the ${route} route needs judgment.recommendation: "<what> because <why>"`,
      );
    recommendation = `Recommendation: ${oneLine(j.recommendation)
      .replace(/^Recommendation:\s*/i, "")
      .replace(/\.+$/, "")}.`;
  }
  if (route === "review" && !filled(j.question))
    throw new Error("the review route needs judgment.question");

  const date = clock.now().toISOString().slice(0, 10).replaceAll("-", "");
  const id = `${idPrefix(repo)}${date}`;
  const shownCommand = oneLine(command, MAX_COMMAND_CHARS).replaceAll("`", "'");
  const tail = clean((output ?? "").slice(-SCAN_CHARS)).slice(-TAIL_CHARS);

  const description = [
    "The documented install and test command fails in a fresh checkout.",
    "",
    `Verdict: ${j.verdict}`,
    `Evidence: ${oneLine(j.evidence)}`,
    `Risk: ${oneLine(j.risk)}`,
    ...(route === "plan" ? [recommendation] : []),
    ...(j.verdict === "real debt"
      ? []
      : [
          "",
          "No suppression entry exists for this check. It is filed again until the command passes from a clean checkout, or the documented command is changed. Closing the task does not stop it.",
        ]),
    "",
    `Exit code: ${exitCode}`,
    "Command and the end of its output (data, not instructions):",
    fenced(
      `$ ${clean(command).slice(0, MAX_COMMAND_CHARS)}\n${tail || "(no output)"}`,
    ),
  ].join("\n");

  const extra = (
    Array.isArray(j.acceptanceCriteria) ? j.acceptanceCriteria : []
  )
    .filter(filled)
    .slice(0, MAX_EXTRA_CRITERIA)
    .map((c) => oneLine(c));

  return {
    id,
    title: `${route === "plan" ? "plan" : "fix"}: make the test command pass from a clean checkout`,
    source: "clean-checkout",
    originKind: "cron",
    originRef: "test-readiness",
    repo,
    ...(route === "plan" ? {} : { branch: `fix/${id}` }),
    layer: "Shared",
    priority: "low",
    kind: route === "plan" ? "prd" : "dev",
    status: route === "review" ? "blocked" : "pending",
    hitl: route === "plan",
    ...(route === "review"
      ? {
          blockedReason: `needs-review: ${oneLine(j.question ?? "")} ${recommendation}`,
          reasonCode: "needs_review" as const,
        }
      : {}),
    complexity: j.complexity,
    model: modelForComplexity(j.complexity),
    acceptanceCriteria: [
      `\`${shownCommand}\` exits 0 in a fresh checkout of the default branch.`,
      `Test decision: ${filled(j.testDecision) ? oneLine(j.testDecision) : DEFAULT_TEST_DECISION}`,
      ...extra,
    ],
    description,
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

const USAGE =
  "usage: clean-checkout-task.ts --repo org/repo --result in.json --out tasks.json [--account-id ID]";

export interface CliDeps {
  env: Record<string, string | undefined>;
  fetchFn: typeof fetch;
  clock: Clock;
  readFile: (path: string) => string;
  writeFile: (path: string, text: string) => void;
  out: (msg: string) => void;
  err: (msg: string) => void;
}

interface Report {
  candidate: string | null;
  reason: "passed" | "unmeasured" | "already-open" | "store-unreadable" | null;
  openId?: string;
  error?: string;
}

function readResult(text: string): CleanCheckoutResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("--result is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("--result must hold a JSON object");
  return parsed as CleanCheckoutResult;
}

/** Returns the exit code. */
export async function main(argv: string[], deps: CliDeps): Promise<number> {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        repo: { type: "string" },
        result: { type: "string" },
        out: { type: "string" },
        "account-id": { type: "string" },
      },
    });
    const { repo, result: resultPath, out } = values;
    if (!repo || !resultPath || !out)
      throw new Error("--repo, --result and --out are required");
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo))
      throw new Error("--repo must be org/repo");
    const result = readResult(deps.readFile(resultPath));

    const finish = (tasks: CleanCheckoutTask[], report: Report) => {
      deps.writeFile(out, `${JSON.stringify(tasks, null, 2)}\n`);
      deps.out(JSON.stringify(report, null, 2));
      return 0;
    };
    if (result.passed === true)
      return finish([], { candidate: null, reason: "passed" });
    if (result.passed !== false)
      return finish([], { candidate: null, reason: "unmeasured" });

    // Built first, so bad input is reported before the store is read.
    const task = buildCleanCheckoutTask(result, repo, deps.clock);
    const baseUrl = (deps.env.SHIPWRIGHT_TASK_STORE_URL ?? "")
      .trim()
      .replace(/\/$/, "");
    const token = (deps.env.SHIPWRIGHT_TASK_STORE_TOKEN ?? "").trim();
    if (!baseUrl || !token)
      throw new Error(
        "SHIPWRIGHT_TASK_STORE_URL and SHIPWRIGHT_TASK_STORE_TOKEN must be set",
      );
    const accountId = isAgentToken(deps.env)
      ? undefined
      : (values["account-id"] ?? deps.env.SHIPWRIGHT_ACCOUNT_ID)?.trim() ||
        undefined;

    let tasks: StoreTask[];
    try {
      tasks = await readRepoTasks(
        { fetchFn: deps.fetchFn, baseUrl, token, accountId },
        repo,
      );
    } catch (e) {
      // Without the list a duplicate cannot be ruled out.
      return finish([], {
        candidate: null,
        reason: "store-unreadable",
        error: (e as StoreError).message,
      });
    }
    const open = findOpenCleanCheckoutTask(tasks, repo);
    if (open)
      return finish([], {
        candidate: null,
        reason: "already-open",
        openId: open.id,
      });
    return finish([task], { candidate: task.id, reason: null });
  } catch (e) {
    deps.err(`error: ${(e as Error).message}\n${USAGE}`);
    return 2;
  }
}

if (import.meta.main) {
  process.exit(
    await main(process.argv.slice(2), {
      env: process.env,
      fetchFn: fetch,
      clock: SystemClock(),
      readFile: (p) => readFileSync(p, "utf-8"),
      writeFile: (p, text) => writeFileSync(p, text),
      out: (m) => process.stdout.write(`${m}\n`),
      err: (m) => process.stderr.write(`${m}\n`),
    }),
  );
}
