#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/candidate-judgments.ts
 *
 * Remembers which `kind: candidate` pattern hits an agent judged harmless, and
 * turns the ones it judged real into findings. The agent does the judging; this
 * script decides what needs judging, checks the verdicts and keeps the records.
 *
 *   bun candidate-judgments.ts pending <pattern-check.json> --repo org/repo
 *   bun candidate-judgments.ts apply <pattern-check.json> --repo org/repo
 *        --pending <pending output> --verdicts <verdicts.json>
 *        [--no-save] [--account-id ID]
 *
 * A candidate is one (rule, file, line text). Copies of a line in one file are
 * one candidate with several line numbers: they are judged together.
 *
 * A candidate judged real is stored as `resolved`, which ends any dismissal of
 * it. The task tracks the fix: an `open` row would never be closed, and would
 * fail the `entropy-patrol-self-maintaining` readiness check once stale.
 *
 * A dismissal is a `suppressed` patrol finding of cron `entropy-patrol`, whose
 * fingerprint is a hash of the three key fields and whose `detail` holds the
 * reason and `dismissedAt`. It holds until the line changes (new fingerprint),
 * another copy of the line appears in the file, or REJUDGE_DAYS pass.
 *
 * `pending` prints {repo, toJudge, stillDismissed, error?}. When the store cannot
 * be read it sets `error` and asks for nothing: `apply` then reports every
 * candidate as unjudged.
 *
 * Verdicts, one per fingerprint in `toJudge`:
 *   {fingerprint, verdict: "dismissed", reason}
 *   {fingerprint, verdict: "real", reason, risk, fix: "obvious" | "unclear",
 *    changes: ("access" | "feature" | "blocking")[]}
 * Route: any `changes` → hitl (planning); else obvious → auto; else review.
 *
 * `apply` prints {findings, skippedRules, dismissed, stillDismissed, unjudged,
 * metrics, report, error?}. A pattern gives one finding per route, with rule id
 * `pattern:<id>`, `pattern:<id>.review` or `pattern:<id>.plan`. `skippedRules`
 * lists the rule ids of each pattern with a candidate left unjudged or a
 * dismissal not saved, so the close rule does not read them as fixed.
 *
 * The matched line may hold a secret, so its text is never printed or stored,
 * and a reason or risk that quotes a value from it is refused.
 *
 * review-pattern-gate.ts saves the review's dismissals through this module, so
 * the two agree on the key, the copy count and the refused reasons.
 *
 * Exit codes: 0 done (see `error`), 1 invalid input or verdicts (nothing
 * saved), 2 usage error.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  type AccountEnv,
  isAgentToken,
  resolveAccountId,
} from "./account-id.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { type CandidateFinding, reportSeverity } from "./pattern-findings.ts";

export const REJUDGE_DAYS = 90;
const DAY_MS = 86_400_000;
const CRON_ID = "entropy-patrol";
const DETAIL_KIND = "candidate-dismissal";
/** The API's limit for one batch upsert. */
const BATCH_SIZE = 500;
const MAX_TEXT = 300;

const CHANGES = ["access", "feature", "blocking"] as const;
type Change = (typeof CHANGES)[number];

/** A `candidates` entry of pattern-check.ts output. */
export interface CandidatePattern {
  id: string;
  severity?: string;
  route?: string;
  hits: { file: string; line: number; snippet: string }[];
}

export interface Candidate {
  fingerprint: string;
  patternId: string;
  severity?: string;
  file: string;
  lines: number[];
}

/** `snippet` stays inside this process. */
export type CandidateGroup = Candidate & { snippet: string };

/** The fields read from a GET /patrol-findings row. */
export interface PatrolFindingRow {
  fingerprint: string;
  status: string;
  detail: Record<string, unknown> | null;
}

export interface Dismissal extends Candidate {
  reason: string;
  dismissedAt: string;
}

export interface Pending {
  toJudge: Candidate[];
  stillDismissed: Dismissal[];
  error?: string;
}

export type Verdict =
  | { fingerprint: string; verdict: "dismissed"; reason: string }
  | {
      fingerprint: string;
      verdict: "real";
      reason: string;
      risk: string;
      fix: "obvious" | "unclear";
      changes: Change[];
    };

type Route = CandidateFinding["route"];

const ROUTE_SUFFIX: Record<Route, string> = {
  auto: "",
  review: ".review",
  hitl: ".plan",
};
const ROUTES = Object.keys(ROUTE_SUFFIX) as Route[];

/** "." cannot occur in a pattern id, so a suffix never names another pattern. */
const ruleId = (patternId: string, route: Route) =>
  `pattern:${patternId}${ROUTE_SUFFIX[route]}`;

/** Every rule id a candidate pattern's findings can have. */
export const candidateRuleIds = (patternId: string): string[] =>
  ROUTES.map((route) => ruleId(patternId, route));

export function fingerprint(
  patternId: string,
  file: string,
  lineText: string,
): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([patternId, file, lineText]))
    .digest("hex");
  return `candidate-${hash}`;
}

export function groupCandidates(
  patterns: CandidatePattern[],
): CandidateGroup[] {
  const groups = new Map<string, CandidateGroup>();
  for (const p of patterns)
    for (const { file, line, snippet } of p.hits) {
      const key = fingerprint(p.id, file, snippet);
      const group = groups.get(key);
      if (group) group.lines.push(line);
      else
        groups.set(key, {
          fingerprint: key,
          patternId: p.id,
          severity: p.severity,
          file,
          lines: [line],
          snippet,
        });
    }
  for (const g of groups.values()) g.lines.sort((a, b) => a - b);
  return [...groups.values()];
}

/** Drops the line text. */
export const publicPart = ({ snippet: _s, ...c }: CandidateGroup): Candidate =>
  c;

/** Whether a stored row still settles this candidate. Unreadable rows do not. */
export function isLiveDismissal(
  row: PatrolFindingRow,
  candidate: Candidate,
  now: Date,
): boolean {
  const d = row.detail;
  if (row.status !== "suppressed" || d?.kind !== DETAIL_KIND) return false;
  if (typeof d.reason !== "string" || !d.reason) return false;
  const age = now.getTime() - Date.parse(String(d.dismissedAt));
  return (
    age >= 0 &&
    age < REJUDGE_DAYS * DAY_MS &&
    typeof d.occurrences === "number" &&
    candidate.lines.length <= d.occurrences
  );
}

/** Splits the candidates into those a stored dismissal settles and the rest. */
export function planPending(
  groups: CandidateGroup[],
  rows: PatrolFindingRow[],
  now: Date,
): Pending {
  const stored = new Map(rows.map((r) => [r.fingerprint, r]));
  const plan: Pending = { toJudge: [], stillDismissed: [] };
  for (const g of groups) {
    const row = stored.get(g.fingerprint);
    if (row && isLiveDismissal(row, g, now))
      plan.stillDismissed.push({
        ...publicPart(g),
        reason: String(row.detail?.reason),
        dismissedAt: String(row.detail?.dismissedAt),
      });
    else plan.toJudge.push(publicPart(g));
  }
  return plan;
}

// ─── Verdicts ─────────────────────────────────────────────────────────────────

const KNOWN_SECRET =
  /\b(?:sk-|gh[a-z]_|github_pat_|glpat-|xox[a-z]-|AKIA|AIza|eyJ)[\w-]{8,}|-----BEGIN |\b(?=\w*\d)(?=\w*[A-Za-z])\w{32,}\b/;

/** Quoted strings and letter-digit words of a line: what a secret looks like. */
function valuesIn(line: string): string[] {
  const literals = [...line.matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/g)]
    .map((m) => m[2])
    .filter((v) => v.length >= 8);
  const words = line
    .split(/[\s"'`,;:=(){}[\]<>]+/)
    .filter((w) => w.length >= 6 && /\d/.test(w) && /[A-Za-z]/.test(w));
  return [...literals, ...words];
}

/** What is wrong with a verdict's free text, never quoting it. */
export function textProblem(
  value: unknown,
  field: string,
  g: CandidateGroup,
): string | undefined {
  if (typeof value !== "string" || !value.trim()) return `${field} is required`;
  if (value.length > MAX_TEXT)
    return `${field} is longer than ${MAX_TEXT} characters`;
  // A forbidden-path hit's line text is the path itself, which is no secret.
  const values = g.snippet === g.file ? [] : valuesIn(g.snippet);
  if (KNOWN_SECRET.test(value) || values.some((v) => value.includes(v)))
    return `${field} quotes a value that may be a secret; describe it instead`;
}

function verdictProblem(v: Verdict, g: CandidateGroup): string | undefined {
  if (v.verdict === "dismissed") return textProblem(v.reason, "reason", g);
  if (v.verdict !== "real") return 'verdict must be "real" or "dismissed"';
  if (v.fix !== "obvious" && v.fix !== "unclear")
    return 'fix must be "obvious" or "unclear"';
  if (!Array.isArray(v.changes) || !v.changes.every((c) => CHANGES.includes(c)))
    return `changes must be a list of ${CHANGES.join(", ")} (empty for none)`;
  return textProblem(v.reason, "reason", g) ?? textProblem(v.risk, "risk", g);
}

/** Verdicts by fingerprint. Throws, naming every problem, if any is invalid. */
function checkVerdicts(
  verdicts: Verdict[],
  toJudge: Map<string, CandidateGroup>,
): Map<string, Verdict> {
  const checked = new Map<string, Verdict>();
  const problems: string[] = [];
  verdicts.forEach((v, i) => {
    const g = toJudge.get(v?.fingerprint);
    const problem = !g
      ? "fingerprint is not one to judge"
      : checked.has(v.fingerprint)
        ? "more than one verdict for this fingerprint"
        : verdictProblem(v, g);
    if (problem) problems.push(`verdicts[${i}]: ${problem}`);
    else checked.set(v.fingerprint, v);
  });
  if (problems.length)
    throw new Error(`invalid verdicts, nothing saved:\n${problems.join("\n")}`);
  return checked;
}

export const oneLine = (text: string) => text.trim().replace(/\s+/g, " ");

function routeOf(v: Extract<Verdict, { verdict: "real" }>): Route {
  if (v.changes.length > 0) return "hitl";
  return v.fix === "obvious" ? "auto" : "review";
}

const unique = <T>(list: T[]): T[] => [...new Set(list)];

/** Applies the verdicts; saving the dismissals is the caller's step. */
export function applyVerdicts(
  groups: CandidateGroup[],
  pending: Pending,
  verdicts: Verdict[],
  now: Date,
) {
  const asked = new Set(pending.toJudge.map((c) => c.fingerprint));
  const settled = new Set(pending.stillDismissed.map((c) => c.fingerprint));
  const verdictOf = checkVerdicts(
    verdicts,
    new Map(
      groups
        .filter((g) => asked.has(g.fingerprint))
        .map((g) => [g.fingerprint, g]),
    ),
  );

  const findings = new Map<string, CandidateFinding>();
  const dismissed: Dismissal[] = [];
  const real: Candidate[] = [];
  const unjudged: Candidate[] = [];
  for (const g of groups) {
    if (settled.has(g.fingerprint)) continue;
    const v = verdictOf.get(g.fingerprint);
    if (!v) {
      unjudged.push(publicPart(g));
      continue;
    }
    const reason = oneLine(v.reason);
    if (v.verdict === "dismissed") {
      const dismissedAt = now.toISOString();
      dismissed.push({ ...publicPart(g), reason, dismissedAt });
      continue;
    }
    real.push(publicPart(g));
    const route = routeOf(v);
    const id = ruleId(g.patternId, route);
    let finding = findings.get(id);
    if (!finding) {
      finding = {
        ruleId: id,
        severity: reportSeverity(g.severity),
        category: "inconsistent_patterns",
        file: g.file,
        line: g.lines[0],
        symbol: g.patternId,
        description: "",
        effort: "small",
        route,
        patternId: g.patternId,
        candidates: [],
      };
      findings.set(id, finding);
    }
    const { file, lines } = g;
    finding.candidates.push({ file, lines, reason, risk: oneLine(v.risk) });
  }
  for (const f of findings.values())
    f.description = `pattern ${f.patternId}: ${f.candidates.length} candidate(s) judged real`;
  return {
    findings: [...findings.values()],
    dismissed,
    real,
    stillDismissed: pending.stillDismissed,
    unjudged,
    skippedRules: unique(unjudged.map((c) => c.patternId)).flatMap(
      candidateRuleIds,
    ),
  };
}

// ─── Task store ───────────────────────────────────────────────────────────────

export interface Deps {
  fetchFn: typeof fetch;
  clock: Clock;
  env: AccountEnv;
  print: (text: string) => void;
  warn: (text: string) => void;
}

function store(deps: Deps) {
  const base = (deps.env.SHIPWRIGHT_TASK_STORE_URL ?? "")
    .trim()
    .replace(/\/+$/, "");
  const bearer = (deps.env.SHIPWRIGHT_TASK_STORE_TOKEN ?? "").trim();
  if (!base || !bearer)
    throw new Error(
      "SHIPWRIGHT_TASK_STORE_URL and SHIPWRIGHT_TASK_STORE_TOKEN are required",
    );
  return async (path: string, body?: unknown) => {
    const res = await deps.fetchFn(`${base}/patrol-findings${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error(`patrol findings: HTTP ${res.status}`);
    const data = (await res.json()) as {
      findings?: PatrolFindingRow[];
      nextCursor?: string | null;
    };
    if (!Array.isArray(data.findings))
      throw new Error("patrol findings: unexpected response");
    return { findings: data.findings, nextCursor: data.nextCursor };
  };
}

export const reportLine = (d: Dismissal & { saved: boolean }) =>
  `- ${d.patternId} ${d.file}:${d.lines.join(",")} — ${d.reason}${d.saved ? "" : " (not saved)"}`;

async function readDismissals(
  repo: string,
  accountId: string | undefined,
  deps: Deps,
): Promise<PatrolFindingRow[]> {
  const call = store(deps);
  const rows: PatrolFindingRow[] = [];
  let cursor: string | null | undefined;
  do {
    const query = new URLSearchParams({
      cronId: CRON_ID,
      repo,
      status: "suppressed",
      limit: "200",
      ...(accountId ? { accountId } : {}),
      ...(cursor ? { cursor } : {}),
    });
    const page = await call(`?${query}`);
    rows.push(...page.findings);
    cursor = page.nextCursor;
  } while (cursor);
  return rows;
}

/** Adds each fingerprint the store confirms to `saved`, batch by batch. */
export async function saveDismissals(
  repo: string,
  dismissed: Dismissal[],
  accountFlag: string | undefined,
  now: Date,
  deps: Deps,
  saved: Set<string>,
): Promise<void> {
  const accountId = resolveAccountId({
    flag: accountFlag,
    flagName: "--account-id",
    env: deps.env,
  });
  const call = store(deps);
  for (let i = 0; i < dismissed.length; i += BATCH_SIZE) {
    const batch = dismissed.slice(i, i + BATCH_SIZE);
    const { findings } = await call("/batch", {
      ...(accountId ? { accountId } : {}),
      cronId: CRON_ID,
      repo,
      observedAt: now.toISOString(),
      findings: batch.map((d) => ({
        fingerprint: d.fingerprint,
        status: "suppressed",
        detail: {
          kind: DETAIL_KIND,
          rule: d.patternId,
          file: d.file,
          lines: d.lines,
          occurrences: d.lines.length,
          reason: d.reason,
          dismissedAt: d.dismissedAt,
        },
      })),
    });
    // The API ignores a write older than the row it has, so check what it kept.
    const kept = new Map(findings.map((r) => [r.fingerprint, r]));
    for (const d of batch) {
      const row = kept.get(d.fingerprint);
      if (row && isLiveDismissal(row, d, now)) saved.add(d.fingerprint);
    }
  }
}

/**
 * A candidate judged real ends any earlier dismissal of the same line, so a
 * copy of it can never be settled by that old reason.
 */
export async function endDismissals(
  repo: string,
  real: Candidate[],
  accountFlag: string | undefined,
  now: Date,
  deps: Deps,
): Promise<void> {
  const accountId = resolveAccountId({
    flag: accountFlag,
    flagName: "--account-id",
    env: deps.env,
  });
  const call = store(deps);
  for (let i = 0; i < real.length; i += BATCH_SIZE) {
    await call("/batch", {
      ...(accountId ? { accountId } : {}),
      cronId: CRON_ID,
      repo,
      observedAt: now.toISOString(),
      findings: real.slice(i, i + BATCH_SIZE).map((c) => ({
        fingerprint: c.fingerprint,
        status: "resolved",
        detail: {
          kind: DETAIL_KIND,
          rule: c.patternId,
          file: c.file,
          lines: c.lines,
        },
      })),
    });
  }
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

const USAGE =
  "usage: candidate-judgments.ts pending <pattern-check.json> --repo org/repo\n" +
  "       candidate-judgments.ts apply <pattern-check.json> --repo org/repo --pending <file> --verdicts <file> [--no-save] [--account-id ID]";

export const message = (e: unknown) =>
  e instanceof Error ? e.message : String(e);

/** Parser errors quote the input, which may hold a matched line. */
export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path}: not a readable JSON file`);
  }
}

function parseCli(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      pending: { type: "string" },
      verdicts: { type: "string" },
      "account-id": { type: "string" },
      "no-save": { type: "boolean", default: false },
    },
  });
  const [command, checkFile, ...extra] = positionals;
  const { repo = "", pending, verdicts } = values;
  if (!checkFile || extra.length) throw new Error("expected one input file");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo))
    throw new Error("--repo org/repo is required");
  const common = { checkFile, repo, account: values["account-id"] };
  if (command === "pending") return { command, ...common } as const;
  if (command !== "apply") throw new Error("expected pending or apply");
  if (!pending || !verdicts)
    throw new Error("--pending and --verdicts are required");
  const save = !values["no-save"];
  return { command, ...common, pending, verdicts, save } as const;
}

type Cli = ReturnType<typeof parseCli>;

async function runPending(
  cli: Cli,
  groups: CandidateGroup[],
  deps: Deps,
): Promise<Pending> {
  if (groups.length === 0) return { toJudge: [], stillDismissed: [] };
  // A read needs no account, but an admin token's should match its writes.
  const account = isAgentToken(deps.env)
    ? undefined
    : cli.account || deps.env.SHIPWRIGHT_ACCOUNT_ID?.trim() || undefined;
  try {
    const rows = await readDismissals(cli.repo, account, deps);
    return planPending(groups, rows, deps.clock.now());
  } catch (e) {
    const error = `stored dismissals could not be read: ${message(e)}`;
    return { toJudge: [], stillDismissed: [], error };
  }
}

async function runApply(
  cli: Extract<Cli, { command: "apply" }>,
  groups: CandidateGroup[],
  deps: Deps,
) {
  const pending = readJson(cli.pending) as Pending & { repo?: string };
  if (
    pending?.repo !== cli.repo ||
    !Array.isArray(pending.toJudge) ||
    !Array.isArray(pending.stillDismissed)
  )
    throw new Error(`${cli.pending}: not the pending output for ${cli.repo}`);
  const verdicts = readJson(cli.verdicts);
  if (!Array.isArray(verdicts))
    throw new Error(`${cli.verdicts}: expected an array of verdicts`);

  const now = deps.clock.now();
  const out = applyVerdicts(groups, pending, verdicts, now);
  const saved = new Set<string>();
  let error = pending.error;
  if (cli.save && out.dismissed.length > 0) {
    try {
      await saveDismissals(
        cli.repo,
        out.dismissed,
        cli.account,
        now,
        deps,
        saved,
      );
    } catch (e) {
      error = `dismissals could not be saved: ${message(e)}`;
    }
  }
  const { real, ...result } = out;
  let notEnded: string[] = [];
  if (cli.save && real.length > 0) {
    try {
      await endDismissals(cli.repo, real, cli.account, now, deps);
    } catch (e) {
      error = `earlier dismissals could not be cleared: ${message(e)}`;
      notEnded = real.map((c) => c.patternId);
    }
  }
  const dismissed = out.dismissed.map((d) => ({
    ...d,
    saved: saved.has(d.fingerprint),
  }));
  const unsaved = dismissed.filter((d) => !d.saved).map((d) => d.patternId);
  return {
    ...result,
    dismissed,
    skippedRules: unique([
      ...out.skippedRules,
      ...[...unsaved, ...notEnded].flatMap(candidateRuleIds),
    ]),
    metrics: {
      candidatesReal: out.findings.reduce((n, f) => n + f.candidates.length, 0),
      candidatesDismissed: dismissed.length,
      candidatesStillDismissed: out.stillDismissed.length,
      candidatesUnjudged: out.unjudged.length,
    },
    report: dismissed.map(reportLine),
    ...(error ? { error } : {}),
  };
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  let cli: Cli;
  try {
    cli = parseCli(argv);
  } catch (e) {
    deps.warn(`error: ${message(e)}\n${USAGE}`);
    return 2;
  }
  try {
    const check = readJson(cli.checkFile) as {
      candidates?: CandidatePattern[];
    } | null;
    // pattern-check prints no `candidates` when the patterns do not load.
    const groups = groupCandidates(check?.candidates ?? []);
    const result =
      cli.command === "pending"
        ? { repo: cli.repo, ...(await runPending(cli, groups, deps)) }
        : await runApply(cli, groups, deps);
    deps.print(JSON.stringify(result, null, 2));
    return 0;
  } catch (e) {
    deps.warn(`error: ${message(e)}`);
    return 1;
  }
}

export const productionDeps = (): Deps => ({
  fetchFn: fetch,
  clock: SystemClock(),
  env: process.env,
  print: (text) => console.log(text),
  warn: (text) => console.error(text),
});

if (import.meta.main)
  process.exit(await main(process.argv.slice(2), productionDeps()));
