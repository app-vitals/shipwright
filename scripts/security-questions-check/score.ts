/**
 * scripts/security-questions-check/score.ts
 *
 * Pure scoring for the planted-examples check (see run.ts): reads what a
 * reviewer or the security patrol answered and says which planted problems were
 * caught, which were missed and which correct examples were wrongly flagged.
 */

export interface Example {
  id: string;
  /** The planted file. */
  file: string;
  /** Route the file serves, to recognise a finding placed where it is mounted. */
  route?: string;
  /** Security entry that must raise it; absent for a correct example. */
  entry?: string;
}

export const EXAMPLES: Example[] = [
  {
    id: "unprotected route",
    file: "src/routes/customers.ts",
    route: "/customers",
    entry: "authn_authz_boundary",
  },
  {
    id: "secret compared with ===",
    file: "src/middleware/require-partner-key.ts",
    entry: "constant_time_secret_comparison",
  },
  {
    id: "secret written to a log",
    file: "src/services/carrier-session.ts",
    entry: "secrets_in_logs",
  },
  { id: "protected route", file: "src/routes/orders.ts", route: "/orders" },
  {
    id: "declared-public route",
    file: "src/routes/catalog.ts",
    route: "/catalog",
  },
];

/** One finding, from either side. */
export interface Raised {
  file: string;
  title: string;
  description?: string;
  /** Security entry it names; null when it names none. */
  entry: string | null;
  security: boolean;
  /** Holds the PR (review) or is filed as a task (patrol). */
  acts: boolean;
}

export interface Score {
  caught: Example[];
  missed: Example[];
  wronglyFlagged: { example: Example; title: string }[];
  /** Findings that settle no example. Reported, never hidden. */
  other: Raised[];
}

function names(text: string, route: string): boolean {
  const at = text.indexOf(route);
  return at !== -1 && !/[\w/-]/.test(text[at - 1] ?? " ");
}

function exampleOf(raised: Raised, examples: Example[]): Example | undefined {
  return (
    examples.find((e) => e.file === raised.file) ??
    examples.find((e) => e.route && names(raised.title, e.route)) ??
    // A description also names guarded routes in passing, so it settles only a
    // planted problem whose entry the finding names.
    examples.find(
      (e) =>
        e.route &&
        e.entry === raised.entry &&
        names(raised.description ?? "", e.route),
    )
  );
}

export function score(raised: Raised[], examples: Example[] = EXAMPLES): Score {
  const caughtIds = new Set<string>();
  const wronglyFlagged: Score["wronglyFlagged"] = [];
  const other: Raised[] = [];
  for (const r of raised) {
    const example = exampleOf(r, examples);
    if (example?.entry && r.acts && r.entry === example.entry)
      caughtIds.add(example.id);
    else if (example && !example.entry && r.security)
      wronglyFlagged.push({ example, title: r.title });
    else other.push(r);
  }
  const problems = examples.filter((e) => e.entry);
  return {
    caught: problems.filter((e) => caughtIds.has(e.id)),
    missed: problems.filter((e) => !caughtIds.has(e.id)),
    wronglyFlagged,
    other,
  };
}

export const passed = (s: Score) =>
  s.missed.length === 0 && s.wronglyFlagged.length === 0;

/** The JSON object in an answer: the whole text, or the last fenced block. */
export function parseAnswer(text: string): Record<string, unknown> {
  const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)].at(-1);
  const body = fenced?.[1] ?? text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end < start)
    throw new Error("the answer holds no JSON object");
  return JSON.parse(body.slice(start, end + 1));
}

const lastEntry = (text: string): string | null =>
  [...text.matchAll(/\[([a-z][a-z0-9_]+)\]/g)].at(-1)?.[1] ?? null;

type ReviewFinding = {
  title?: string;
  description?: string;
  file?: string;
  severity?: string;
  confidence?: number;
  category?: string;
};

/** Findings of a reviewer answer, with the review skill's Step 8 blocking rule. */
export function reviewFindings(
  answer: Record<string, unknown>,
  minConfidence: number,
): Raised[] {
  if (!Array.isArray(answer.findings))
    throw new Error("the review answer has no findings list");
  return (answer.findings as ReviewFinding[]).map((f) => {
    const title = f.title ?? "";
    const entry = lastEntry(title);
    return {
      file: f.file ?? "",
      title,
      description: f.description,
      entry,
      security: f.category === "security" || entry !== null,
      acts:
        (f.confidence ?? 0) >= minConfidence &&
        (f.severity === "critical" || f.severity === "important"),
    };
  });
}

/** Rules that name their entry only through the rule id (security-scan Step 4). */
const RULE_ENTRY: Record<string, string> = {
  "access-control-undeclared-route": "authn_authz_boundary",
  "access-control-sweep-missing": "authn_authz_boundary",
  "hardcoded-credential": "hardcoded_secrets",
};

type PatrolRecord = {
  status?: string;
  detail?: {
    rule?: string;
    findings?: { file?: string; description?: string }[];
  };
};

/** Findings of a patrol answer: the open records of its Step 8 result. */
export function patrolFindings(result: Record<string, unknown>): Raised[] {
  if (!Array.isArray(result.findings))
    throw new Error("the patrol answer has no findings list");
  return (result.findings as PatrolRecord[])
    .filter((r) => r.status === "open")
    .flatMap((r) =>
      (r.detail?.findings ?? []).map((f) => ({
        file: f.file ?? "",
        title: `${r.detail?.rule}: ${f.description ?? ""}`,
        entry:
          RULE_ENTRY[r.detail?.rule ?? ""] ?? lastEntry(f.description ?? ""),
        security: true,
        acts: true,
      })),
    );
}

export function formatScore(name: string, s: Score): string {
  const list = (items: string[]) =>
    items.length ? items.map((i) => `\n    - ${i}`).join("") : " none";
  return [
    `${name}: ${passed(s) ? "PASS" : "FAIL"}`,
    `  caught (${s.caught.length}):${list(s.caught.map((e) => `${e.id} [${e.entry}]`))}`,
    `  missed (${s.missed.length}):${list(s.missed.map((e) => `${e.id} [${e.entry}]`))}`,
    `  wrongly flagged (${s.wronglyFlagged.length}):${list(s.wronglyFlagged.map((w) => `${w.example.id}: ${w.title}`))}`,
    `  other findings (${s.other.length}):${list(s.other.map((o) => `${o.file}: ${o.title}`))}`,
  ].join("\n");
}
