/**
 * Block reason codes and expected resolvers (pipeline-friction Feature 1).
 *
 * Pure module, no database access. This is the only home of the codes. The tables in the
 * unblock skill are generated from it (`bun run generate:unblock-table`).
 */

export type Resolver = "human" | "automation" | "either";
export type ResolverOrUnknown = Resolver | "unknown";

export const UNCLASSIFIED = "unclassified";
export const NONE = "none";

export interface SeededReasonCode {
  code: string;
  resolver: Resolver;
  /** Text must start with this (case-sensitive). */
  prefix?: string;
  /** Text must contain this (case-sensitive). When `prefix` is also set, both must hold. */
  substring?: string;
  /** For text with no fixed prefix or substring. Anchor it, so prose does not match. */
  pattern?: RegExp;
  /** Sample raw text that the row matches; used by tests. */
  sample: string;
  /** True when the unblock skill's pattern table lists this row. */
  inUnblock: boolean;
}

/** Pattern rows, in match order: the first row that matches wins. */
export const SEEDED_REASON_CODES: readonly SeededReasonCode[] = [
  {
    code: "main_red",
    resolver: "either",
    prefix: "main_red:",
    sample: "main_red: main @ abc1234 is failing build, test",
    inUnblock: true,
  },
  {
    code: "external_ci",
    resolver: "human",
    prefix: "external_ci:",
    sample: "external_ci: deploy-preview — registry outage",
    inUnblock: true,
  },
  {
    code: "ci_flaky",
    resolver: "automation",
    prefix: "ci_flaky:",
    sample: "ci_flaky: e2e failed again after one rerun",
    inUnblock: true,
  },
  {
    code: "ci_needs_human",
    resolver: "human",
    prefix: "ci_needs_human:",
    sample: "ci_needs_human: needs a credential rotation",
    inUnblock: true,
  },
  {
    code: "patch_no_progress",
    resolver: "either",
    prefix: "patch dispatch made no progress",
    sample:
      "patch dispatch made no progress at abc1234 — still unsettled: failing CI",
    inUnblock: false,
  },
  {
    code: "orphaned",
    resolver: "automation",
    prefix: "orphaned --",
    sample: "orphaned -- PR does not exist on GitHub",
    inUnblock: false,
  },
  {
    code: "invalid_task",
    resolver: "either",
    prefix: "missing_branch",
    sample: "missing_branch",
    inUnblock: false,
  },
  {
    code: "invalid_task",
    resolver: "either",
    prefix: "missing_command",
    sample: "missing_command",
    inUnblock: false,
  },
  {
    code: "invalid_task",
    resolver: "either",
    prefix: "misrouted_needs_plan_session_not_dev_task",
    sample: "misrouted_needs_plan_session_not_dev_task",
    inUnblock: false,
  },
  {
    code: "precondition_missing",
    resolver: "either",
    prefix: "plan_source_not_found:",
    sample: "plan_source_not_found: planning/widgets is on no branch",
    inUnblock: false,
  },
  {
    code: "precondition_missing",
    resolver: "either",
    prefix: "plan_session_autonomous_no_spec:",
    sample: "plan_session_autonomous_no_spec: no spec to plan from",
    inUnblock: false,
  },
  {
    code: "precondition_missing",
    resolver: "either",
    prefix: "plan_session_account_unclear",
    sample: "plan_session_account_unclear",
    inUnblock: false,
  },
  {
    code: "precondition_missing",
    resolver: "either",
    prefix: "plan_session_invalid_session_slug",
    sample: "plan_session_invalid_session_slug",
    inUnblock: false,
  },
  {
    code: "plan_contradiction",
    resolver: "human",
    prefix: "plan_session_autonomous_hard_contradiction:",
    sample: "plan_session_autonomous_hard_contradiction: a contradicts b",
    inUnblock: false,
  },
  {
    code: "methodology_failed",
    resolver: "either",
    prefix: "plan_session_methodology_",
    sample: "plan_session_methodology_schema_invalid: no tasks",
    inUnblock: false,
  },
  {
    code: "needs_plan",
    resolver: "human",
    prefix: "needs-plan:",
    sample: "needs-plan: spans two services",
    inUnblock: false,
  },
  // dev-task non-retryable failures: `{METHOD} {endpoint} returned {status}`
  {
    code: "api_call_failed",
    resolver: "either",
    pattern: /^(?:GET|HEAD|POST|PUT|PATCH|DELETE) \S+ returned [45]\d\d\b/,
    sample: "GET /prs/claim returned 403",
    inUnblock: false,
  },
  // and `{script} failed: {status or exit code}`, where the script is a file or path
  {
    code: "api_call_failed",
    resolver: "either",
    pattern:
      /^(?:(?:bash|sh|node|python3?|bun(?: run)?) )?[\w./-]*[./][\w./-]* failed: (?:(?:status|exit(?: code| status)?) )?\d{1,3}$/,
    sample: "scripts/publish.sh failed: exit code 126",
    inUnblock: false,
  },
  {
    code: "access_required",
    resolver: "human",
    pattern:
      /^repo \S+ was removed from the agent(?:'s repos| because its bound GitHub user lost push access| because the agent App was uninstalled from its org)/,
    sample: "repo acme/widgets was removed from the agent's repos",
    inUnblock: false,
  },
  {
    code: "access_required",
    resolver: "human",
    prefix: "needs access:",
    sample: "needs access: read permission on actions for the scan workflow",
    inUnblock: false,
  },
  {
    code: "post_merge_ci_failed",
    resolver: "human",
    substring: "Post-merge CI failed",
    sample: "Post-merge CI failed — run 123",
    inUnblock: true,
  },
  {
    code: "squash_merge_failed",
    resolver: "either",
    substring: "Squash merge failed",
    sample: "Squash merge failed — conflict",
    inUnblock: true,
  },
  {
    code: "branch_protection",
    resolver: "human",
    substring: "Merge blocked by branch protection",
    sample: "Merge blocked by branch protection — needs approval",
    inUnblock: true,
  },
  {
    code: "gate",
    resolver: "human",
    prefix: "gate:",
    sample:
      "gate: review missing shipwright:code-reviewer (2 consecutive misses; no further automatic attempt)",
    inUnblock: true,
  },
  {
    code: "skip_spin",
    resolver: "either",
    prefix: "Auto-blocked after",
    substring: "consecutive skips",
    sample:
      "Auto-blocked after 5 consecutive skips (dispatched but found nothing to do)",
    inUnblock: true,
  },
  {
    code: "ci_streak",
    resolver: "human",
    prefix: "Auto-blocked after",
    substring: "consecutive patch cycles hitting the same CI failure",
    sample:
      "Auto-blocked after 3 consecutive patch cycles hitting the same CI failure (build)",
    inUnblock: true,
  },
  {
    code: "needs_review",
    resolver: "human",
    prefix: "needs-review:",
    sample: "needs-review: choose one of a, b",
    inUnblock: false,
  },
  {
    code: "post_merge_ci_pending",
    resolver: "either",
    substring: "Post-merge CI still pending",
    sample: "Post-merge CI still pending",
    inUnblock: false,
  },
  {
    code: "post_merge_ci_pending",
    resolver: "either",
    substring: "No GitHub Actions runs observed on the post-merge",
    sample: "No GitHub Actions runs observed on the post-merge",
    inUnblock: false,
  },
  {
    code: "post_merge_ci_pending",
    resolver: "either",
    substring: "No post-merge CI run appeared",
    sample: "No post-merge CI run appeared",
    inUnblock: false,
  },
  {
    code: "post_merge_ci_pending",
    resolver: "either",
    substring: "Post-merge CI never triggered",
    sample: "Post-merge CI never triggered",
    inUnblock: false,
  },
  {
    code: "post_merge_deploy_failed",
    resolver: "human",
    substring: "Deploy stage failed",
    sample: "Deploy stage failed",
    inUnblock: false,
  },
  {
    code: "post_merge_deploy_failed",
    resolver: "human",
    substring: "Deploy stage cancelled",
    sample: "Deploy stage cancelled",
    inUnblock: false,
  },
  {
    code: "post_merge_deploy_failed",
    resolver: "human",
    substring: "Post-merge deploy",
    sample: "Post-merge deploy",
    inUnblock: false,
  },
  {
    code: "implementation_blocked",
    resolver: "human",
    substring: "implementation_blocked_after_model_escalation",
    sample: "implementation_blocked_after_model_escalation",
    inUnblock: true,
  },
  {
    code: "requirements_not_met",
    resolver: "human",
    substring: "requirements_not_met",
    sample: "requirements_not_met",
    inUnblock: true,
  },
  {
    code: "pr_creation_failed",
    resolver: "either",
    substring: "pr_creation_failed",
    sample: "pr_creation_failed",
    inUnblock: true,
  },
  {
    code: "ci_max_retries_exhausted",
    resolver: "human",
    substring: "ci_max_retries_exhausted",
    sample: "ci_max_retries_exhausted",
    inUnblock: true,
  },
  {
    code: "pattern_violations",
    resolver: "either",
    substring: "pattern_violations",
    sample: "pattern_violations",
    inUnblock: true,
  },
  {
    code: "merge_conflict",
    resolver: "either",
    substring: "merge-conflict",
    sample: "merge-conflict resolution blocked",
    inUnblock: true,
  },
  {
    code: "review_disagreement",
    resolver: "human",
    substring: "second-round disagreement",
    sample: "second-round disagreement with reviewer",
    inUnblock: true,
  },
  {
    code: "structurally_unfixable",
    resolver: "human",
    substring: "structurally unfixable",
    sample: "structurally unfixable: write under .claude/**",
    inUnblock: true,
  },
  {
    code: "withheld_for_privacy",
    resolver: "human",
    substring: "withheld for privacy",
    sample: "finding withheld for privacy — a person needs to look — blocked",
    inUnblock: true,
  },
  {
    code: "review_finding_fix_blocked",
    resolver: "either",
    substring: "review-finding fix blocked",
    sample: "review-finding fix blocked",
    inUnblock: true,
  },
  {
    code: "ci_fix_blocked",
    resolver: "either",
    substring: "CI-fix blocked",
    sample: "CI-fix blocked after 3 attempts",
    inUnblock: true,
  },
];

/** Generic codes with no pattern row; written only through an explicit `reasonCode`. */
export const GENERIC_REASON_CODES: Readonly<Record<string, Resolver>> = {
  superseded: "automation",
  contract_change_gate: "human",
  needs_decision: "human",
  quality_gate_failed: "human",
  policy_guard: "human",
  waiting_on_dependency: "either",
  human_in_progress: "human",
  patrol_reopen: "either",
  /** The free-form escape: a reason the table does not cover yet. */
  other: "either",
};

const RESOLVER_BY_CODE: ReadonlyMap<string, Resolver> = new Map<
  string,
  Resolver
>([
  ...SEEDED_REASON_CODES.map((r) => [r.code, r.resolver] as const),
  ...Object.entries(GENERIC_REASON_CODES),
]);

function matches(row: SeededReasonCode, text: string): boolean {
  if (row.prefix !== undefined && !text.startsWith(row.prefix)) return false;
  if (row.substring !== undefined && !text.includes(row.substring))
    return false;
  if (row.pattern !== undefined && !row.pattern.test(text)) return false;
  return true;
}

/**
 * Derive a reason code. An explicit non-blank code wins; otherwise the first matching
 * seeded row; otherwise `unclassified`. Blank text (and no explicit code) is `none`.
 */
export function deriveReasonCode(
  text: string | null | undefined,
  explicit?: string | null,
): string {
  if (explicit !== undefined && explicit !== null && explicit.trim() !== "")
    return explicit;
  if (text === undefined || text === null || text.trim() === "") return NONE;
  for (const row of SEEDED_REASON_CODES) {
    if (matches(row, text)) return row.code;
  }
  return UNCLASSIFIED;
}

/** Expected resolver for a code; `unknown` for an unseeded code and for `unclassified`. */
export function resolverFor(code: string): ResolverOrUnknown {
  return RESOLVER_BY_CODE.get(code) ?? "unknown";
}

/** Every code belongs to exactly one category; a code not listed here is `unnamed`. */
export const REASON_CATEGORIES = {
  ci: [
    "main_red",
    "external_ci",
    "ci_flaky",
    "ci_needs_human",
    "ci_streak",
    "ci_max_retries_exhausted",
    "ci_fix_blocked",
  ],
  post_merge: [
    "post_merge_ci_failed",
    "post_merge_ci_pending",
    "post_merge_deploy_failed",
  ],
  review: [
    "review_disagreement",
    "review_finding_fix_blocked",
    "structurally_unfixable",
    "withheld_for_privacy",
    "quality_gate_failed",
    "pattern_violations",
  ],
  merge: ["squash_merge_failed", "branch_protection", "merge_conflict"],
  /** The plan no longer fits. */
  plan: [
    "requirements_not_met",
    "invalid_task",
    "precondition_missing",
    "plan_contradiction",
    "implementation_blocked",
  ],
  /** A person has to decide. */
  decision: [
    "needs_review",
    "needs_plan",
    "needs_decision",
    "contract_change_gate",
    "policy_guard",
    "access_required",
    "human_in_progress",
  ],
  no_progress: ["skip_spin", "patch_no_progress"],
  adherence: ["gate"],
  tooling: ["pr_creation_failed", "api_call_failed", "methodology_failed"],
  housekeeping: ["superseded", "orphaned", "patrol_reopen"],
  dependency: ["waiting_on_dependency"],
  unnamed: [UNCLASSIFIED, NONE, "other"],
} as const satisfies Record<string, readonly string[]>;

export type ReasonCategory = keyof typeof REASON_CATEGORIES;

export const REASON_CATEGORY_NAMES = Object.keys(
  REASON_CATEGORIES,
) as ReasonCategory[];

export function isReasonCategory(value: string): value is ReasonCategory {
  return (REASON_CATEGORY_NAMES as string[]).includes(value);
}

const CATEGORY_BY_CODE: ReadonlyMap<string, ReasonCategory> = new Map(
  REASON_CATEGORY_NAMES.flatMap((category) =>
    REASON_CATEGORIES[category].map((code) => [code, category] as const),
  ),
);

export function categoryFor(code: string): ReasonCategory {
  return CATEGORY_BY_CODE.get(code) ?? "unnamed";
}

export interface ClassifiedReason {
  code: string;
  resolver: ResolverOrUnknown;
  category: ReasonCategory;
}

/**
 * Classify a recorded block on read. A stored `unclassified` is derived again from the
 * raw text, so later rows apply to history; any other stored code is kept.
 */
export function classifyBlockReason(
  storedCode: string | null | undefined,
  text: string | null | undefined,
): ClassifiedReason {
  const code = deriveReasonCode(
    text,
    storedCode === UNCLASSIFIED ? null : storedCode,
  );
  return { code, resolver: resolverFor(code), category: categoryFor(code) };
}

export interface MainRedGroupKey {
  /** Base-branch commit named in the reason (`{main-sha}`). */
  baseCommit: string;
  /** Failing check signature (`{signature}`). */
  check: string;
}

const MAIN_RED_RE = /^main_red:\s+\S+\s+@\s+(\S+)\s+is failing\s+(\S.*)$/s;

/**
 * Parse `main_red: {base} @ {main-sha} is failing {signature}`. Returns null for text
 * that is not a `main_red:` reason or does not carry both parts.
 */
export function parseMainRedGroupKey(
  text: string | null | undefined,
): MainRedGroupKey | null {
  if (!text) return null;
  const m = MAIN_RED_RE.exec(text.trim());
  if (!m) return null;
  return { baseCommit: m[1] as string, check: (m[2] as string).trim() };
}
