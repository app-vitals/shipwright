/**
 * admin/src/coding/layering-guard.ts
 *
 * Pure, source-text scanner behind `layering-guard.unit.test.ts` for the admin coding route handlers.
 * It encodes the handler half of the "Layering rule" in docs/architecture.md:
 * a handler is a thin adapter, so it must not
 *
 *  1. construct `ForbiddenError` (an access rule belongs in a policy or
 *     service module),
 *  2. answer a literal `403` itself (the same rule, spelled as a response:
 *     `c.json(body, 403)`, `{ status: 403 }` or `c.status(403)`), nor
 *  3. reach the database directly: a value import of a Prisma client module or
 *     `PrismaClient`, or a call such as `prisma.model.findMany(...)` /
 *     `prisma.$transaction(...)`,
 *  4. gate on a role itself (`role-gate`): `isAdmin` used as a condition
 *     (`if (isAdmin)`, `!isAdmin`, `isAdmin ? a : b`, `isAdmin && x`,
 *     `isAdmin === true`) or a role compared to a literal
 *     (`scope.role === "member"`). Passing `isAdmin` on
 *     as an argument to a policy or resolver is not a gate, nor
 *  5. decide an access rule directly (`access-rule`): compare an
 *     account, agent or caller-email value to another value with
 *     `===` / `!==` (`a.accountId === selectedAccountId`). Null and undefined
 *     tests and `typeof` shape checks are not rules.
 *
 * Type-only imports are erased at runtime and stay allowed. Comments and string
 * contents are blanked first so prose cannot trip or hide a violation. The
 * current tree is held to a per-occurrence allowlist (a file-wide exemption
 * would pass a new violation in the same file): each entry excuses exactly
 * `count` matching occurrences, so a new line identical to a reviewed one
 * still fails.
 *
 * Same scanner shape as task-store/src/layering-guard.ts; the workspaces share
 * no source, so each keeps its own small copy.
 */

export type HandlerViolationKind =
  | "forbidden-error"
  | "forbidden-response"
  | "prisma-access"
  | "role-gate"
  | "access-rule";

export interface HandlerViolation {
  kind: HandlerViolationKind;
  line: number;
  /** Trimmed source text of the offending line (what an allowlist entry matches). */
  snippet: string;
}

export interface HandlerAllowance {
  file: string;
  kind: HandlerViolationKind;
  /** Substring of the offending line, so only that occurrence is permitted. */
  snippet: string;
  /**
   * How many matching occurrences this entry excuses (default 1). Extra
   * matches fail the scan; fewer make the entry stale.
   */
  count?: number;
  reason: string;
}

/**
 * Reviewed exceptions. The adherence handlers (agents-api-coding.ts) have none:
 * their access rules live in adherence-access-policy.ts. The admin-ui-*.ts
 * entries are the handler-level role gates and access comparisons that predate
 * the widened rule (page handlers still resolve a view scope or pick an
 * account themselves). A new entry needs a reason a reviewer accepts, and a
 * stale entry fails the guard.
 */
export const HANDLER_ALLOWLIST: readonly HandlerAllowance[] = [
  {
    file: "admin-ui-coding.ts",
    kind: "role-gate",
    snippet: "if (isAdmin) return true;",
    reason:
      "assertCanManageAgent short-circuits for an admin; the agent-management rule has no shared policy module yet, so the admin branch lives with the check.",
  },
  {
    file: "admin-ui-coding.ts",
    kind: "access-rule",
    snippet:
      "accessibleAgents.filter((a) => a.accountId === selectedAccountId)",
    count: 2,
    reason:
      "Narrows the agent picker to the account chosen in the selector (agent list and agent detail); a view filter over already-authorised agents, not an access decision.",
  },
  {
    file: "admin-ui-coding.ts",
    kind: "access-rule",
    snippet: "agent.accountId !== selectedAccountId",
    reason:
      "Agent detail page rejects an agent outside the selected account; the selector is a view scope and access itself was checked by assertAgentAccess just above.",
  },
  {
    file: "admin-ui-coding.ts",
    kind: "access-rule",
    snippet: "sessionInfo.owner?.trim().toLowerCase() ===",
    reason:
      "Decides whether to show the Assign to me button (is the caller already the owner); a display hint, the task-store re-checks on PATCH.",
  },
  {
    file: "admin-ui-coding.ts",
    kind: "forbidden-response",
    snippet: 'if (view.kind === "none") return new Response("Forbidden"',
    count: 7,
    reason:
      "A caller with no resolved view scope gets 403 from the page handler; the scope is resolved by resolveTaskReadView/resolveTaskStoreView (the policy), the handler only renders its answer.",
  },
  {
    file: "admin-ui-coding.ts",
    kind: "forbidden-response",
    snippet: 'return new Response("Forbidden", { status: 403 });',
    count: 2,
    reason:
      "Agent configure route and the agent-scoped page answer 403 on the result of assertCanManageAgent / the resolved view; the rule itself lives in those helpers.",
  },
  {
    file: "admin-ui-sessions-list.ts",
    kind: "role-gate",
    snippet: 'if (isAdmin) return { agentIds: "all", repos: [] };',
    reason:
      "resolveCallerVisibility maps the admin flag to the unrestricted VisibilityScope; it is the resolver the page calls, not a handler-level gate.",
  },
  {
    file: "admin-ui-sessions-list.ts",
    kind: "role-gate",
    snippet: 'callerScope.role === "member"',
    reason:
      "Distinguishes a member (repo-pinned) from an owner when pinning the account for the session list; no shared role-view policy module covers this resolver yet.",
  },
  {
    file: "admin-ui-sessions-list.ts",
    kind: "role-gate",
    snippet: "const viewScope: RoleViewScope = isAdmin",
    reason:
      "Builds the RoleViewScope from the admin flag for the list page; the same mapping resolveRoleViewScope performs elsewhere.",
  },
  {
    file: "admin-ui-sessions-list.ts",
    kind: "role-gate",
    snippet: "if (isAdmin && deps.listAccounts)",
    reason:
      "Only an admin gets the account selector list; non-admins are pinned to their own account.",
  },
  {
    file: "admin-ui-sessions-list.ts",
    kind: "role-gate",
    snippet: "if (isAdmin) selectedAccountId = selection.accountId;",
    reason:
      "Only an admin may choose the account via the selector; others stay pinned.",
  },
  {
    file: "admin-ui-sessions-list.ts",
    kind: "role-gate",
    snippet: "const accountId = isAdmin",
    reason:
      "Admin uses the selected account, others their pinned account, when querying the task-store.",
  },
  {
    file: "admin-ui-system-crons.ts",
    kind: "role-gate",
    snippet: "c.var.isAdmin === true",
    count: 2,
    reason:
      "Builds the viewer scope (admin sees every cron, owner their account's, otherwise none) for the system-crons pages; no shared policy module yet.",
  },
  {
    file: "admin-ui-system-crons.ts",
    kind: "access-rule",
    snippet: "accounts.find((a) => a.id === viewer.accountId)",
    reason:
      "Looks the owner viewer's account up in the account list to show its name; a display lookup.",
  },
  {
    file: "admin-ui-system-crons.ts",
    kind: "access-rule",
    snippet: "accounts.find((a) => a.id === accountId)",
    reason:
      "Looks the selected account up in the account list to show its name; a display lookup.",
  },
  {
    file: "admin-ui-system-crons.ts",
    kind: "access-rule",
    snippet: "cron.accountId === account.id",
    reason:
      "Page filter: shows crons of the selected account plus global ones; the task-store already scoped the read to the viewer.",
  },
];

/** Source files the guard holds to the rule (relative to `admin/src/coding`). */
export const HANDLER_FILES: readonly string[] = [
  "agents-api-coding.ts",
  // The admin-ui-*.ts files that register routes. The other admin-ui-*.ts
  // files are view renderers with no handler (and no c.var) to hold to the rule.
  "admin-ui-coding.ts",
  "admin-ui-session-admin-actions.ts",
  "admin-ui-sessions-list.ts",
  "admin-ui-system-crons.ts",
  "admin-ui-version.ts",
];

const PRISMA_MODULE = /prisma/i;
/** A literal 403 answer: `c.json(body, 403)`, `{ status: 403 }`, `c.status(403)`. */
const FORBIDDEN_RESPONSE =
  /,\s*403\s*\)|\bstatus\s*:\s*403\b|\.\s*status\s*\(\s*403\s*\)/g;
/** `isAdmin` in a test position (not merely passed on as an argument). */
const ADMIN_GATE =
  /(?:\bif\s*\(\s*|!\s*|&&\s*|\|\|\s*|\?\s*)(?:[\w$]+\s*\??\.\s*)*isAdmin\b|\b(?:[\w$]+\s*\??\.\s*)*isAdmin\s*(?:\?(?![.?])|&&|\|\||[!=]==|\)\s*(?:return|throw|\{))/g;
const ROLE_LITERAL = "[\"'](?:admin|owner|member|viewer|platform)[\"']";
/** A role compared to a literal: `x.role === "member"`. */
const ROLE_COMPARE = new RegExp(
  String.raw`\b(?:role|callerRole)\s*\)?\s*[!=]==\s*${ROLE_LITERAL}|${ROLE_LITERAL}\s*[!=]==\s*[\w$.()?]*\b(?:role|callerRole)\b`,
  "g",
);
/** An account/agent/caller-email value compared to another value (not null/undefined). */
const ACCESS_COMPARE =
  /(?:\b(?:accountId|agentId|callerEmail|userEmail|ownerEmail|accountSlug)\b)\s*[!=]==\s*(?!(?:null|undefined)\b)[\w$"'`(]|[!=]==\s*[\w$.]*\b(?:accountId|agentId|callerEmail|userEmail|ownerEmail)\b(?!\s*[!=]==)/g;
const PRISMA_CALL =
  /\bprisma\s*\??\.\s*(?:\$\w+|\w+\s*\??\.\s*(?:find\w*|create\w*|update\w*|upsert|delete\w*|count|aggregate|groupBy))/g;

/** Blank comments and string contents (keeping quotes), preserving newlines. */
function mask(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i] as string;
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") {
        out += " ";
        i++;
      }
    } else if (c === "/" && n === "*") {
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      out += "  ";
      i += 2;
    } else if (c === '"' || c === "'" || c === "`") {
      out += c;
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === "\\") {
          out += " ";
          i++;
        }
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

function lineOf(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (src[i] === "\n") line++;
  return line;
}

function lineTextAt(src: string, index: number): string {
  const start = src.lastIndexOf("\n", index) + 1;
  const end = src.indexOf("\n", index);
  return src.slice(start, end < 0 ? undefined : end).trim();
}

/** Value (non-type) specifier names of an import clause. */
function valueSpecifiers(clause: string): string[] {
  const c = clause.trim();
  if (/^type\s/.test(c)) return [];
  const names: string[] = [];
  const braces = c.match(/\{([\s\S]*)\}/);
  const outside = c
    .replace(/\{[\s\S]*\}/, "")
    .replace(/,/g, " ")
    .trim();
  if (outside) names.push(outside.replace(/^\*\s+as\s+/, ""));
  if (braces) {
    for (const raw of (braces[1] as string).split(",")) {
      const s = raw.trim();
      if (!s || /^type\s/.test(s)) continue;
      names.push(s.split(/\s+as\s+/)[0] as string);
    }
  }
  return names;
}

export function scanHandlerSource(source: string): HandlerViolation[] {
  const masked = mask(source);
  const out: HandlerViolation[] = [];
  const add = (kind: HandlerViolationKind, index: number) =>
    out.push({
      kind,
      line: lineOf(masked, index),
      snippet: lineTextAt(source, index),
    });

  // Import specifiers need the real module string, so scan comment-blanked
  // source with string contents intact.
  const noComments = source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(
      /(^|[^:"'`\\])\/\/[^\n]*/g,
      (m, p) => p + " ".repeat(m.length - p.length),
    );
  const importRe = /\bimport\s+([\s\S]*?)\s+from\s+(["'])([^"']+)\2/g;
  for (let m = importRe.exec(noComments); m; m = importRe.exec(noComments)) {
    const clause = m[1] as string;
    if (/["'`;]/.test(clause)) continue;
    const values = valueSpecifiers(clause);
    if (values.length === 0) continue;
    if (PRISMA_MODULE.test(m[3] as string) || values.includes("PrismaClient")) {
      add("prisma-access", m.index);
    }
  }

  for (const m of masked.matchAll(PRISMA_CALL)) add("prisma-access", m.index);
  for (const m of masked.matchAll(/\bnew\s+ForbiddenError\b/g)) {
    add("forbidden-error", m.index);
  }
  for (const m of masked.matchAll(FORBIDDEN_RESPONSE)) {
    add("forbidden-response", m.index);
  }

  // Role gates and direct access rules. Role literals need the string
  // contents, so those patterns run on comment-blanked source; the rest on
  // the fully masked source. One violation per kind per line.
  const seen = new Set<string>();
  const addOnce = (kind: HandlerViolationKind, index: number) => {
    const key = `${kind}:${lineOf(masked, index)}`;
    if (seen.has(key)) return;
    seen.add(key);
    add(kind, index);
  };
  for (const m of masked.matchAll(ADMIN_GATE)) addOnce("role-gate", m.index);
  for (const m of noComments.matchAll(ROLE_COMPARE)) {
    addOnce("role-gate", m.index);
  }
  for (const m of masked.matchAll(ACCESS_COMPARE)) {
    // `typeof scope.accountId === "string"` is a shape check, not a rule.
    if (/\btypeof\s+[\w$.?]*$/.test(masked.slice(0, m.index))) continue;
    addOnce("access-rule", m.index);
  }
  return out.sort((a, b) => a.line - b.line);
}

function matches(
  file: string,
  a: HandlerAllowance,
  v: HandlerViolation,
): boolean {
  return a.file === file && a.kind === v.kind && v.snippet.includes(a.snippet);
}

/**
 * Violations of `file` not covered by a per-occurrence allowance. Each entry
 * excuses at most `count` (default 1) matches, in source order.
 */
export function unallowedViolations(
  file: string,
  violations: readonly HandlerViolation[],
  allowlist: readonly HandlerAllowance[] = HANDLER_ALLOWLIST,
): HandlerViolation[] {
  const left = allowlist.map((a) => a.count ?? 1);
  return violations.filter((v) => {
    const i = allowlist.findIndex(
      (a, j) => (left[j] as number) > 0 && matches(file, a, v),
    );
    if (i < 0) return true;
    left[i] = (left[i] as number) - 1;
    return false;
  });
}

/**
 * Entries of `allowlist` for `file` that no longer match exactly `count`
 * (default 1) occurrences in `violations`; the guard fails on any of them.
 */
export function staleAllowances(
  file: string,
  violations: readonly HandlerViolation[],
  allowlist: readonly HandlerAllowance[] = HANDLER_ALLOWLIST,
): HandlerAllowance[] {
  return allowlist.filter(
    (a) =>
      a.file === file &&
      violations.filter((v) => matches(file, a, v)).length < (a.count ?? 1),
  );
}
