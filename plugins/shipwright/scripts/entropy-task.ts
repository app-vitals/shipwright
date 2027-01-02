/**
 * plugins/shipwright/scripts/entropy-task.ts
 *
 * The shared shape of a script-built entropy task, per
 * references/patrol-task-standard.md: used by entropy-baseline.ts (tooling
 * findings) and pattern-tasks.ts (pattern findings).
 *
 * What a script cannot judge arrives as `judged` on the finding. Without it the
 * task claims nothing beyond what the deterministic scan showed. The rule's
 * route is a minimum: auto < review < plan.
 */

export type Route = "auto" | "review" | "plan";

const ROUTES: Route[] = ["auto", "review", "plan"];
const VERDICTS = ["real debt", "false alarm", "rule weakness"] as const;

export interface Judged {
  verdict?: (typeof VERDICTS)[number];
  /** What was read or run, with file:line, and what it showed. */
  evidence?: string;
  risk?: string;
  /** Escalates the rule's route; `hitl` means `plan`. Never lowers it. */
  route?: Route | "hitl";
  /** `<what> because <why>`, used when the task waits for a person. */
  recommendation?: string;
  /** The exact exemption or rule change; required unless the verdict is real debt. */
  proposal?: string;
  /** Extra criteria: applicable pattern rules, caller re-checks. */
  acceptanceCriteria?: string[];
}

export interface PlannedTask {
  id: string;
  title: string;
  source: "entropy-fix";
  originKind: "cron";
  originRef: "entropy-patrol";
  repo: string;
  kind: "dev" | "prd";
  branch?: string;
  layer: "Shared";
  priority: "low";
  status: "pending" | "blocked";
  hitl: boolean;
  blockedReason?: string;
  reasonCode?: "needs_review";
  acceptanceCriteria: string[];
  complexity: number;
  model: "haiku" | "sonnet" | "opus";
  description: string;
}

export interface TaskSpec {
  id: string;
  repo: string;
  /** Title after the `Entropy fix:` / `Entropy plan:` prefix. */
  subject: string;
  ruleRoute: Route;
  judged?: Judged;
  /** Description text above the Verdict lines. */
  body: string;
  /** The `Rule:` line without its `Route:` field. */
  ruleLine: string;
  evidence: string;
  risk: string;
  /** Question of a review task when the finding is real debt. */
  question: string;
  /** `<what> because <why>` for a real-debt task left at the rule's route. */
  recommendation: string;
  criteria: string[];
  complexity: number;
}

function validate(j: unknown, id: string): Judged {
  const fail = (why: string): never => {
    throw new Error(`${id}: judged ${why}`);
  };
  if (typeof j !== "object" || j === null || Array.isArray(j))
    fail("must be an object");
  const judged = j as Judged;
  if (judged.verdict !== undefined && !VERDICTS.includes(judged.verdict))
    fail(`verdict must be one of: ${VERDICTS.join(", ")}`);
  if (judged.route !== undefined && ![...ROUTES, "hitl"].includes(judged.route))
    fail(`route must be one of: ${ROUTES.join(", ")}, hitl`);
  for (const k of ["evidence", "risk", "recommendation", "proposal"] as const) {
    const v = judged[k];
    if (v !== undefined && (typeof v !== "string" || !v.trim()))
      fail(`${k} must be a non-empty string`);
  }
  if (judged.recommendation && !/\sbecause\s/.test(judged.recommendation))
    fail("recommendation must read `<what> because <why>`");
  const extra = judged.acceptanceCriteria;
  if (
    extra !== undefined &&
    (!Array.isArray(extra) || extra.some((c) => typeof c !== "string"))
  )
    fail("acceptanceCriteria must be an array of strings");
  if (
    judged.verdict &&
    judged.verdict !== "real debt" &&
    !(judged.evidence && judged.proposal)
  )
    fail(`verdict "${judged.verdict}" needs evidence and proposal`);
  return judged;
}

const higher = (a: Route, b: Route): Route =>
  ROUTES.indexOf(a) > ROUTES.indexOf(b) ? a : b;

/** The plan-session table's model tier for a complexity score. */
const modelFor = (complexity: number): PlannedTask["model"] =>
  complexity <= 2 ? "haiku" : complexity <= 4 ? "sonnet" : "opus";

const EXEMPTION_CRITERIA = [
  "The exemption or rule change proposed in the description, as the person approved or edited it, is applied, and nothing else changes.",
  "The scan that reported this finding no longer reports it.",
  "Test decision: an exemption changes no test; a change to what a rule detects adds or updates a test for the case it got wrong. No test is retired.",
];

export function buildEntropyTask(spec: TaskSpec): PlannedTask {
  const judged = validate(spec.judged ?? {}, spec.id);
  const verdict = judged.verdict ?? "real debt";
  const realDebt = verdict === "real debt";
  const asked = judged.route === "hitl" ? "plan" : (judged.route ?? "auto");
  const route = higher(
    higher(spec.ruleRoute, asked),
    realDebt ? "auto" : "review",
  );
  const plan = route === "plan";

  const fallback = !realDebt
    ? `approve the proposed change because the finding was judged a ${verdict}`
    : route !== spec.ruleRoute
      ? `${plan ? "plan the fix before any code changes" : "decide on the fix before an agent makes it"} because the finding was judged to need a person`
      : spec.recommendation;
  const recommendation = `Recommendation: ${(judged.recommendation ?? fallback)
    .trim()
    .replace(/^Recommendation:\s*/i, "")
    .replace(/\.+$/, "")}.`;

  const criteria = [
    ...(realDebt ? spec.criteria : EXEMPTION_CRITERIA),
    // A blank bullet would be a blank criterion, which the cap does not file.
    ...(judged.acceptanceCriteria ?? []).filter((c) => c.trim()),
  ];
  const complexity = realDebt ? spec.complexity : 1;

  const description = [
    spec.body,
    "",
    ...(realDebt
      ? []
      : [
          "Proposed change (nothing is applied until a person decides):",
          judged.proposal as string,
          "",
        ]),
    `Verdict: ${verdict}`,
    `Evidence: ${judged.evidence ?? spec.evidence}`,
    `Risk: ${judged.risk ?? spec.risk}`,
    ...(plan ? [recommendation] : []),
    "",
    `${spec.ruleLine} | Route: ${route}`,
  ].join("\n");

  const base = {
    id: spec.id,
    title: `Entropy ${plan ? "plan" : "fix"}: ${spec.subject}`,
    source: "entropy-fix" as const,
    originKind: "cron" as const,
    originRef: "entropy-patrol" as const,
    repo: spec.repo,
    layer: "Shared" as const,
    priority: "low" as const,
    acceptanceCriteria: plan
      ? criteria.map(
          (c) => `Every follow-on fix task planned from this requires: ${c}`,
        )
      : criteria,
    complexity,
    model: modelFor(complexity),
    description,
  };
  if (plan) return { ...base, kind: "prd", status: "pending", hitl: true };

  const dev = {
    ...base,
    kind: "dev" as const,
    branch: `fix/${spec.id.toLowerCase()}`,
    hitl: false,
  };
  if (route === "auto") return { ...dev, status: "pending" };
  const question = realDebt
    ? spec.question
    : `${spec.subject} was judged a ${verdict}. Apply the proposed change, or fix the code?`;
  return {
    ...dev,
    status: "blocked",
    blockedReason: `needs-review: ${question} ${recommendation}`,
    reasonCode: "needs_review",
  };
}
