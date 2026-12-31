/**
 * plugins/shipwright/scripts/suppressions.ts
 *
 * Parse, match and expiry evaluation for `.shipwright/suppressions.yml`: the
 * `suppressions` list (scanner findings) and the `patternExemptions` list
 * (pattern-check occurrences, matched by pattern-check.ts).
 * Schema and semantics: references/suppressions-schema.md.
 *
 * Self-contained (imports only js-yaml and dependency-free siblings) so it
 * runs from the plugin cache install location.
 */

import * as yaml from "js-yaml";
import type { Clock } from "./clock.ts";
import { SystemClock } from "./clock.ts";
import { isEnvCheckId, MET_CHECK_IDS } from "./environments-checks.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

export type SuppressionRule =
  | "osv"
  | "grype"
  | "entropy"
  | "posture"
  | "duplication"
  | "contract"
  | "environment";
/**
 * `met`: the goal is reached another way, proven by a CI job. Rule `environment`,
 * or the missing dependency scan (`posture` on DEPENDENCY_SCAN_WORKFLOW).
 */
export type SuppressionStatus = "false_positive" | "accepted_risk" | "met";

export const DEFAULT_ACCEPTED_RISK_DAYS = 90;

/** `match.path` of security-scan's `posture-cve-scan-missing` finding. */
export const DEPENDENCY_SCAN_WORKFLOW = ".github/workflows/dependency-scan.yml";

/** Required stable match-key fields per rule. Line numbers are never part of a key. */
export const MATCH_KEYS: Record<SuppressionRule, readonly string[]> = {
  osv: ["cve", "package"],
  grype: ["cve", "package"],
  entropy: ["file", "symbol"],
  posture: ["path"],
  duplication: ["pattern"],
  contract: ["class", "path"],
  environment: ["check"],
};

/** Who decided to tolerate something, why, and until when. */
export interface Decision {
  status: SuppressionStatus;
  reason: string;
  addedBy: string;
  /** YYYY-MM-DD */
  date: string;
  /** YYYY-MM-DD; present for accepted_risk only. Active through the end of this day (UTC). */
  expires?: string;
}

/** The CI job that proves a `met` entry. */
export interface MetProof {
  /** Repo path, `.github/workflows/<file>`. */
  workflow: string;
  /** Job id: its key under `jobs:`. */
  job: string;
}

export interface Suppression extends Decision {
  rule: SuppressionRule;
  match: Record<string, string>;
  /** Present for `met` only. */
  proof?: MetProof;
}

/** One reviewed pattern-check occurrence. Its key lives apart from `suppressions`. */
export interface PatternExemption extends Decision {
  pattern: string;
  /** Repo-relative, forward-slash path. */
  file: string;
  /** The violation's `snippet` exactly as pattern-check reports it. */
  snippet: string;
}

/** A scanner finding. Extra fields (e.g. `line`) are ignored for matching. */
export interface Finding {
  rule: string;
  cve?: string;
  /** Other ids for the same advisory (GHSA, GO, CVE). An entry's `cve` matches any of them. */
  aliases?: string[];
  package?: string;
  file?: string;
  symbol?: string;
  path?: string;
  /** Short name of an accepted duplication pattern (rule `duplication`). */
  pattern?: string;
  /** Catalog class id of a contract-driven finding (rule `contract`). */
  class?: string;
  /** Environments patrol check id (rule `environment`). */
  check?: string;
  line?: number;
}

export interface ExpiryResult {
  expired: boolean;
  /** Whole days until the expires day ends; null when the entry never expires. */
  daysRemaining: number | null;
}

export class SuppressionsError extends Error {
  constructor(public readonly errors: string[]) {
    super(
      `Invalid suppressions file:\n${errors.map((e) => `  - ${e}`).join("\n")}`,
    );
    this.name = "SuppressionsError";
  }
}

// ─── Dates ────────────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function toDateString(v: unknown): string | null {
  if (v instanceof Date)
    return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  if (
    typeof v === "string" &&
    DATE_RE.test(v) &&
    !Number.isNaN(Date.parse(`${v}T00:00:00Z`))
  )
    return v;
  return null;
}

/** Default accepted_risk expiry: `date` + `days` (default 90), as YYYY-MM-DD. */
export function defaultExpiry(
  date: string,
  days: number = DEFAULT_ACCEPTED_RISK_DAYS,
): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

// ─── Parse ────────────────────────────────────────────────────────────────────

const isNonBlank = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "";

export const isMapping = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The list under top-level `key`; empty when the file or the key is absent. */
function loadList(text: string, key: string): unknown[] {
  if (text.trim() === "") return [];
  let doc: unknown;
  try {
    doc = yaml.load(text);
  } catch (e) {
    throw new SuppressionsError([`YAML parse error: ${(e as Error).message}`]);
  }
  if (doc === undefined || doc === null) return [];
  const list = (doc as Record<string, unknown>)[key];
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list))
    throw new SuppressionsError([`\`${key}\` must be a list`]);
  return list;
}

/**
 * Validate the decision fields every entry carries, pushing each problem onto
 * `errors`. The result is complete only when nothing was pushed.
 */
function readDecision(
  e: Record<string, unknown>,
  at: string,
  errors: string[],
  allowMet = false,
  noMet = 'status met is only allowed for rule "environment"',
): Decision {
  const status = e.status as SuppressionStatus;
  if (status === "met") {
    if (!allowMet) errors.push(`${at}: ${noMet}`);
  } else if (status !== "false_positive" && status !== "accepted_risk") {
    errors.push(
      `${at}: status must be false_positive or accepted_risk${allowMet ? " (or met)" : ""}`,
    );
  }
  if (!isNonBlank(e.reason))
    errors.push(`${at}: reason is required and must be non-empty`);
  if (!isNonBlank(e.addedBy))
    errors.push(`${at}: addedBy is required and must be non-empty`);

  const date = toDateString(e.date);
  if (date === null)
    errors.push(`${at}: date is required and must be YYYY-MM-DD`);

  let expires: string | undefined;
  if (e.expires !== undefined && e.expires !== null) {
    const x = toDateString(e.expires);
    if (x === null) errors.push(`${at}: expires must be YYYY-MM-DD`);
    else expires = x;
  }
  if (status === "accepted_risk" && e.expires == null) {
    errors.push(
      `${at}: expires is required for accepted_risk (suggested: ${date ? defaultExpiry(date) : "date + 90 days"})`,
    );
  }
  if ((status === "false_positive" || status === "met") && e.expires != null) {
    errors.push(`${at}: ${status} entries never expire; remove expires`);
  }
  if (date && expires && expires < date)
    errors.push(`${at}: expires (${expires}) is before date (${date})`);

  return {
    status,
    reason: isNonBlank(e.reason) ? e.reason.trim() : "",
    addedBy: isNonBlank(e.addedBy) ? e.addedBy.trim() : "",
    date: date ?? "",
    ...(expires ? { expires } : {}),
  };
}

const WORKFLOW_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const JOB_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** Validate what only a `met` entry carries; returns its proof. */
function readMet(
  e: Record<string, unknown>,
  check: string | undefined,
  at: string,
  errors: string[],
): MetProof {
  if (check && !(MET_CHECK_IDS as readonly string[]).includes(check)) {
    const why = isEnvCheckId(check) ? "; it asks for that exact method" : "";
    errors.push(
      `${at}: status met is not allowed for check "${check}"${why} (allowed: ${MET_CHECK_IDS.join(", ")})`,
    );
  }
  if (typeof e.reason === "string" && /[\r\n]/.test(e.reason.trim()))
    errors.push(`${at}: reason must be one line that says how the goal is met`);
  if (!isMapping(e.proof)) {
    errors.push(
      `${at}: proof is required for met and must be a mapping of workflow and job`,
    );
    return { workflow: "", job: "" };
  }
  const { workflow, job, ...rest } = e.proof;
  const workflowOk = typeof workflow === "string" && WORKFLOW_RE.test(workflow);
  const jobOk = typeof job === "string" && JOB_ID_RE.test(job);
  if (!workflowOk)
    errors.push(
      `${at}: proof.workflow must be a workflow path such as .github/workflows/ci.yml`,
    );
  if (!jobOk)
    errors.push(`${at}: proof.job must be the id of a job in that workflow`);
  for (const key of Object.keys(rest))
    errors.push(`${at}: unexpected proof.${key}`);
  return { workflow: workflowOk ? workflow : "", job: jobOk ? job : "" };
}

/**
 * Validate every entry of the list under `key`. Throws SuppressionsError listing
 * every problem found; `read` returns the entry, used only when it pushed none.
 */
function parseList<T>(
  text: string,
  key: string,
  read: (e: Record<string, unknown>, at: string, errors: string[]) => T,
): T[] {
  const errors: string[] = [];
  const out: T[] = [];
  loadList(text, key).forEach((raw, i) => {
    const at = `${key}[${i}]`;
    if (!isMapping(raw)) {
      errors.push(`${at}: entry must be a mapping`);
      return;
    }
    const before = errors.length;
    const entry = read(raw, at, errors);
    if (errors.length === before) out.push(entry);
  });
  if (errors.length > 0) throw new SuppressionsError(errors);
  return out;
}

/**
 * Parse and validate the `suppressions` list. Throws SuppressionsError listing
 * every problem found. Empty input yields no entries. `patternExemptions` is not
 * read here, so a bad exemption cannot break a suppression consumer.
 */
export function parseSuppressions(text: string): Suppression[] {
  return parseList(text, "suppressions", (e, at, errors) => {
    const rule = e.rule as SuppressionRule;
    const ruleOk = typeof rule === "string" && Object.hasOwn(MATCH_KEYS, rule);
    if (!ruleOk) {
      errors.push(
        `${at}: unknown rule "${String(e.rule)}" (expected one of ${Object.keys(MATCH_KEYS).join(", ")})`,
      );
    }

    const match: Record<string, string> = {};
    if (!isMapping(e.match)) {
      errors.push(`${at}: match is required and must be a mapping`);
    } else if (ruleOk) {
      const m = e.match;
      for (const key of MATCH_KEYS[rule]) {
        if (!isNonBlank(m[key]))
          errors.push(`${at}: match.${key} is required for rule "${rule}"`);
        else match[key] = m[key];
      }
      for (const key of Object.keys(m)) {
        if (!MATCH_KEYS[rule].includes(key)) {
          errors.push(
            key === "line" || key === "column"
              ? `${at}: match.${key} is not allowed; match keys must not contain line numbers`
              : `${at}: unexpected match.${key} for rule "${rule}"`,
          );
        }
      }
    }

    const isEnvironment = rule === "environment";
    const allowMet =
      isEnvironment ||
      (rule === "posture" && match.path === DEPENDENCY_SCAN_WORKFLOW);
    const decision = readDecision(
      e,
      at,
      errors,
      allowMet,
      rule === "posture"
        ? `status met is allowed for rule "posture" only on match.path "${DEPENDENCY_SCAN_WORKFLOW}" (the missing dependency scan)`
        : undefined,
    );
    // A contract key ({class, path}) is file-wide across subtypes, so it must
    // be time-bound: false_positive (never expires) is not allowed.
    if (rule === "contract" && decision.status === "false_positive") {
      errors.push(
        `${at}: rule "contract" entries must be accepted_risk with expires; the class + path key covers every finding of that class in the file`,
      );
    }
    if (allowMet && decision.status === "met")
      return {
        rule,
        match,
        ...decision,
        proof: readMet(e, match.check, at, errors),
      };
    return { rule, match, ...decision };
  });
}

const EXEMPTION_TARGET = ["pattern", "file", "snippet"] as const;
const EXEMPTION_KEYS = new Set<string>([
  ...EXEMPTION_TARGET,
  "status",
  "reason",
  "addedBy",
  "date",
  "expires",
]);

/**
 * Parse and validate the `patternExemptions` list. Same error and empty-input
 * behaviour as parseSuppressions, and the same status/date/expires rules.
 */
export function parsePatternExemptions(text: string): PatternExemption[] {
  return parseList(text, "patternExemptions", (e, at, errors) => {
    const target = { pattern: "", file: "", snippet: "" };
    for (const key of EXEMPTION_TARGET) {
      const v = e[key];
      if (!isNonBlank(v))
        errors.push(`${at}: ${key} is required and must be non-empty`);
      else target[key] = v;
    }
    for (const key of Object.keys(e)) {
      if (EXEMPTION_KEYS.has(key)) continue;
      errors.push(
        key === "line" || key === "column"
          ? `${at}: ${key} is not allowed; entries match on line text, not position`
          : `${at}: unknown key "${key}"`,
      );
    }
    return { ...target, ...readDecision(e, at, errors) };
  });
}

// ─── Expiry ───────────────────────────────────────────────────────────────────

/**
 * An accepted_risk entry is active through the whole `expires` day (UTC) and
 * expired from 00:00:00Z the following day. No other status expires.
 */
export function evaluateExpiry(
  entry: Pick<Decision, "status" | "expires">,
  clock: Clock = SystemClock(),
): ExpiryResult {
  if (entry.status !== "accepted_risk" || !entry.expires)
    return { expired: false, daysRemaining: null };
  const endMs = Date.parse(`${entry.expires}T00:00:00Z`) + DAY_MS;
  const remaining = endMs - clock.now().getTime();
  return {
    expired: remaining <= 0,
    daysRemaining: Math.max(0, Math.floor(remaining / DAY_MS)),
  };
}

// ─── Match ────────────────────────────────────────────────────────────────────

function keyMatches(entry: Suppression, finding: Finding): boolean {
  if (entry.rule !== finding.rule) return false;
  const f = finding as unknown as Record<string, unknown>;
  return MATCH_KEYS[entry.rule].every((key) => {
    const want = entry.match[key];
    const got = f[key];
    if (typeof want !== "string") return false;
    if (key === "cve") return advisoryIds(finding).includes(want.toUpperCase());
    return typeof got === "string" && want === got;
  });
}

/** Upper-cased advisory ids of a finding: its `cve` plus any `aliases`. */
function advisoryIds(finding: Finding): string[] {
  const ids = [finding.cve, ...(finding.aliases ?? [])];
  return ids.flatMap((id) =>
    typeof id === "string" ? [id.toUpperCase()] : [],
  );
}

/**
 * Find the suppression entry matching a finding by rule + stable match key.
 * Expired entries are skipped unless `includeExpired` is set. A `met` entry never
 * matches: it counts only while its CI job passes (ci-proof.ts).
 */
export function findSuppression(
  entries: Suppression[],
  finding: Finding,
  clock: Clock = SystemClock(),
  opts: { includeExpired?: boolean } = {},
): Suppression | undefined {
  return entries.find(
    (e) =>
      e.status !== "met" &&
      keyMatches(e, finding) &&
      (opts.includeExpired || !evaluateExpiry(e, clock).expired),
  );
}

/** Result of applying suppressions to a batch of findings. */
export interface FilterResult<F extends Finding = Finding> {
  kept: F[];
  suppressed: F[];
  /** Expired entries, reported once each so the scan can flag them as no longer suppressing. */
  expired: Suppression[];
}

/** Drop findings matched by an active entry; report every expired entry. */
export function filterFindings<F extends Finding>(
  entries: Suppression[],
  findings: F[],
  clock: Clock = SystemClock(),
): FilterResult<F> {
  const kept: F[] = [];
  const suppressed: F[] = [];
  for (const f of findings)
    (findSuppression(entries, f, clock) ? suppressed : kept).push(f);
  return {
    kept,
    suppressed,
    expired: entries.filter((e) => evaluateExpiry(e, clock).expired),
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

/** Both lists of a suppressions file, with the problems of both in one error. */
function parseFile(text: string) {
  const errors = new Set<string>();
  const collect = <T>(parse: (t: string) => T[]): T[] => {
    try {
      return parse(text);
    } catch (e) {
      if (!(e instanceof SuppressionsError)) throw e;
      for (const message of e.errors) errors.add(message);
      return [];
    }
  };
  const entries = collect(parseSuppressions);
  const exemptions = collect(parsePatternExemptions);
  if (errors.size > 0) throw new SuppressionsError([...errors]);
  return { entries, exemptions };
}

/**
 * `bun suppressions.ts <suppressions.yml>` — validate both lists and print a summary.
 * `bun suppressions.ts --filter <suppressions.yml> <findings.json>` — print
 * `{kept, suppressed, expired}` for a JSON array of findings.
 */
if (import.meta.main && process.argv[2] === "--filter") {
  const [, , , file, findingsFile] = process.argv;
  if (!file || !findingsFile) {
    console.error(
      "usage: suppressions.ts --filter <suppressions.yml> <findings.json>",
    );
    process.exit(2);
  }
  try {
    const sf = Bun.file(file);
    const entries = (await sf.exists())
      ? parseSuppressions(await sf.text())
      : [];
    const findings = JSON.parse(
      await Bun.file(findingsFile).text(),
    ) as Finding[];
    console.log(JSON.stringify(filterFindings(entries, findings)));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
} else if (import.meta.main) {
  const file = process.argv[2] ?? ".shipwright/suppressions.yml";
  const f = Bun.file(file);
  try {
    const { entries, exemptions } = parseFile(
      (await f.exists()) ? await f.text() : "",
    );
    const expired = (list: Decision[]) =>
      list.filter((e) => evaluateExpiry(e).expired).length;
    console.log(
      JSON.stringify({
        file,
        entries: entries.length,
        expired: expired(entries),
        patternExemptions: exemptions.length,
        expiredPatternExemptions: expired(exemptions),
      }),
    );
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
