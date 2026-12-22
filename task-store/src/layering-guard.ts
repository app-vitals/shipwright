/**
 * task-store/src/layering-guard.ts
 *
 * Pure, source-text scanners behind `layering-guard.unit.test.ts`. They encode
 * the route half of the "Layering rule" in docs/architecture.md: a route file
 * is a thin adapter, so it must not
 *
 *  1. take a VALUE import of the Prisma client (`prisma-client.ts`,
 *     `@prisma/client`, or `PrismaClient` from the package index), nor
 *  2. `throw new ForbiddenError(...)` itself (access rules belong in services).
 *
 * Decided structurally, not by text grep:
 *  - `import type { ... }` and inline `type X` specifiers are erased at
 *    runtime and are legitimate edge typing (e.g. `import type { Prisma }`).
 *  - Non-client runtime values re-exported from the index (the `Prisma`
 *    namespace used for `Prisma.XScalarFieldEnum` metadata, and enums such as
 *    `PrOrigin` / `PrPhase`) are schema vocabulary for request validation, not
 *    a database handle, so they stay allowed. Only `PrismaClient` and the
 *    client modules are database access.
 *  - Comments are stripped first so prose cannot trip or hide a violation.
 */

export type RouteViolationKind =
  | "prisma-client-import"
  | "forbidden-error"
  | "account-id";

export interface RouteViolation {
  kind: RouteViolationKind;
  line: number;
  detail: string;
  /** Trimmed source text of the offending line (what an allowlist entry matches). */
  snippet: string;
}

export interface ForbiddenErrorAllowance {
  file: string;
  /** Substring of the offending line, so only that occurrence is permitted. */
  snippet: string;
  reason: string;
}

/**
 * Individual `new ForbiddenError` occurrences a route file may keep, each with
 * the reviewed reason. Per occurrence, not per file: a new throw in the same
 * file still fails. Empty since the last access rule moved into a service; a
 * stale entry fails the guard so the list cannot rot.
 */
export const FORBIDDEN_ERROR_ALLOWLIST: readonly ForbiddenErrorAllowance[] = [];

export interface AccountIdAllowance {
  file: string;
  /** Substring of the offending line. Each entry excuses exactly ONE occurrence. */
  snippet: string;
  reason: string;
}

/**
 * Route occurrences of `accountId` stamping or resolution (an `accountId`
 * identifier in code, or a call to `resolveWriteAccountId` /
 * `resolveAccountScope`) that predate the rule. The rule: a route hands the
 * caller (`principalFromContext`) to a service, and the service resolves and
 * stamps the account. These are the places where a route still names the
 * account itself; each is one occurrence, so a new one in the same file fails.
 * Moving the account rule into the service retires the entry (a stale entry
 * fails the guard).
 */
export const ACCOUNT_ID_ALLOWLIST: readonly AccountIdAllowance[] = [
  {
    file: "readiness-snapshots.ts",
    snippet: "const accountId = resolveWriteAccountId(c, body.accountId)",
    reason:
      "POST names the write account itself (agent token's, else body/query, else 422); the account rule belongs in ReadinessSnapshotService.",
  },
  {
    file: "coverage-snapshots.ts",
    snippet: "const accountId = resolveWriteAccountId(c, body.accountId)",
    reason:
      "POST names the write account itself; the account rule belongs in CoverageSnapshotService.",
  },
  {
    file: "cron-runs.ts",
    snippet: "const accountId = resolveWriteAccountId(c, body.accountId)",
    reason:
      "POST names the write account itself; the account rule belongs in RepoCronRunService.",
  },
  {
    file: "patrol-findings.ts",
    snippet: "const accountId = resolveWriteAccountId(c, body.accountId)",
    reason:
      "POST names the write account itself; the account rule belongs in PatrolFindingService.",
  },
  {
    file: "documents.ts",
    snippet: "const accountId = input.repo",
    reason:
      "POST /documents resolves the write account from the repo lookup, falling back to the caller's; the rule belongs in DocumentService.",
  },
  {
    file: "documents.ts",
    snippet: ": resolveWriteAccountId(c);",
    reason:
      "Fallback branch of the same POST /documents account resolution as above.",
  },
  {
    file: "sessions.ts",
    snippet: "accountId: resolveAccountScope(c)",
    reason:
      "GET /sessions list resolves the read scope in the route; it belongs in SessionService via the Principal.",
  },
  {
    file: "sessions.ts",
    snippet: 'accountId: c.req.query("accountId")',
    reason:
      "Single-session routes pass the raw ?accountId= to the service's account disambiguation; the route should hand over the Principal only.",
  },
  {
    file: "prs.ts",
    snippet: "() => resolveWriteAccountId(c),",
    reason:
      "PR write route resolves the account before calling PullRequestService; the account rule belongs in the service.",
  },
  {
    file: "prs.ts",
    snippet: "resolveWriteAccountId(c),",
    reason:
      "PR write route resolves the account before calling PullRequestService (first of two such call sites).",
  },
  {
    file: "prs.ts",
    snippet: "resolveWriteAccountId(c),",
    reason:
      "PR write route resolves the account before calling PullRequestService (second of two such call sites).",
  },
  {
    file: "system-crons.ts",
    snippet: "accountId: resolveAccountScope(c)",
    reason:
      "GET /system-crons resolves the read scope in the route; it belongs in SystemCronService via the Principal.",
  },
  {
    file: "system-crons.ts",
    snippet: "const accountId = resolveWriteAccountId(c);",
    reason:
      "Create resolves the write account in the route; the account rule belongs in SystemCronService.",
  },
  {
    file: "system-crons.ts",
    snippet: "const accountId = resolveWriteAccountId(c);",
    reason:
      "Delete resolves the write account in the route; the account rule belongs in SystemCronService.",
  },
  {
    file: "system-crons.ts",
    snippet: "resolveWriteAccountId(c),",
    reason:
      "Per-cron route (update/enable/disable/fire/last-trigger/triggers) passes the resolved account into SystemCronService instead of the Principal alone.",
  },
  {
    file: "system-crons.ts",
    snippet: "resolveWriteAccountId(c),",
    reason:
      "Per-cron route (update/enable/disable/fire/last-trigger/triggers) passes the resolved account into SystemCronService instead of the Principal alone.",
  },
  {
    file: "system-crons.ts",
    snippet: "resolveWriteAccountId(c),",
    reason:
      "Per-cron route (update/enable/disable/fire/last-trigger/triggers) passes the resolved account into SystemCronService instead of the Principal alone.",
  },
  {
    file: "system-crons.ts",
    snippet: "resolveWriteAccountId(c),",
    reason:
      "Per-cron route (update/enable/disable/fire/last-trigger/triggers) passes the resolved account into SystemCronService instead of the Principal alone.",
  },
  {
    file: "system-crons.ts",
    snippet: "resolveWriteAccountId(c),",
    reason:
      "Per-cron route (update/enable/disable/fire/last-trigger/triggers) passes the resolved account into SystemCronService instead of the Principal alone.",
  },
  {
    file: "system-crons.ts",
    snippet: "resolveWriteAccountId(c),",
    reason:
      "Per-cron route (update/enable/disable/fire/last-trigger/triggers) passes the resolved account into SystemCronService instead of the Principal alone.",
  },
  {
    file: "tasks.ts",
    snippet: "for (const task of tasks) task.accountId = accountId;",
    reason:
      "Bulk create stamps the resolved accountId on each task body in the route; TaskService.bulk should stamp it from the Principal.",
  },
  {
    file: "tasks.ts",
    snippet: 'c.get("accountId") !== null',
    reason:
      "Create-conflict handling branches on the caller's account in the route; the service should raise the right error for the Principal.",
  },
  {
    file: "tasks.ts",
    snippet: "delete body.accountId;",
    reason:
      "Route strips a client-supplied accountId so the service can stamp it; the service should ignore the field instead.",
  },
  {
    file: "tasks.ts",
    snippet: 'accountId: c.req.query("accountId"),',
    reason:
      "Create passes the raw ?accountId= to the service (first of two call sites: single create and bulk).",
  },
  {
    file: "tasks.ts",
    snippet: "for (const task of tasks) delete task.accountId;",
    reason:
      "Bulk create strips client-supplied accountId from each task in the route; the service should ignore the field.",
  },
  {
    file: "tasks.ts",
    snippet: 'accountId: c.req.query("accountId"),',
    reason:
      "Create passes the raw ?accountId= to the service (second of two call sites).",
  },
];

/**
 * Violations of `file` not covered by a per-occurrence allowance. A
 * `forbidden-error` entry may match any line containing its snippet; an
 * `account-id` entry is consumed by the first occurrence it matches, so N
 * identical lines need N entries.
 */
export function unallowedViolations(
  file: string,
  violations: readonly RouteViolation[],
  allowlist: readonly ForbiddenErrorAllowance[] = FORBIDDEN_ERROR_ALLOWLIST,
  accountIdAllowlist: readonly AccountIdAllowance[] = ACCOUNT_ID_ALLOWLIST,
): RouteViolation[] {
  const unused = accountIdAllowlist.filter((a) => a.file === file);
  return violations.filter((v) => {
    if (v.kind === "forbidden-error") {
      return !allowlist.some(
        (a) => a.file === file && v.snippet.includes(a.snippet),
      );
    }
    if (v.kind === "account-id") {
      const i = unused.findIndex((a) => v.snippet.includes(a.snippet));
      if (i < 0) return true;
      unused.splice(i, 1);
      return false;
    }
    return true;
  });
}

/** Entries of `allowlist` for `file` that no violation consumed (stale). */
export function staleAccountIdAllowances(
  file: string,
  violations: readonly RouteViolation[],
  allowlist: readonly AccountIdAllowance[] = ACCOUNT_ID_ALLOWLIST,
): AccountIdAllowance[] {
  const lines = violations
    .filter((v) => v.kind === "account-id")
    .map((v) => v.snippet);
  const stale: AccountIdAllowance[] = [];
  for (const a of allowlist.filter((x) => x.file === file)) {
    const i = lines.findIndex((l) => l.includes(a.snippet));
    if (i < 0) stale.push(a);
    else lines.splice(i, 1);
  }
  return stale;
}

export type ServiceViolationKind = "optional-principal";

export interface ServiceViolation {
  kind: ServiceViolationKind;
  line: number;
  detail: string;
  snippet: string;
}

export type RequestPathViolationKind = "system-principal";

export interface RequestPathViolation {
  kind: RequestPathViolationKind;
  line: number;
  detail: string;
  snippet: string;
}

/**
 * Non-test source files that may name `SYSTEM_PRINCIPAL`: the definition, the
 * two reapers (internal callers with no token), the test-only principal
 * helpers and this scanner. Everything else in `task-store/src` (routes, services, auth, app) is
 * request-path code and gets its Principal from the caller.
 */
export const SYSTEM_PRINCIPAL_ALLOWED_FILES: readonly string[] = [
  "access-policy.ts",
  "stale-claim-reaper.ts",
  "session-retention-reaper.ts",
  "test-principal.ts",
  "pr-claim-test-helpers.ts",
  // The scanner source itself names the token in its own prose and patterns.
  "layering-guard.ts",
];

export interface SystemPrincipalAllowance {
  file: string;
  /** Substring of the offending line; each entry excuses exactly one occurrence. */
  snippet: string;
  reason: string;
}

/** Individual request-path `SYSTEM_PRINCIPAL` uses that are reviewed and kept. */
export const SYSTEM_PRINCIPAL_ALLOWLIST: readonly SystemPrincipalAllowance[] =
  [];

/** Request-path violations of `file` not covered by the allowed files or allowlist. */
export function unallowedRequestPathViolations(
  file: string,
  violations: readonly RequestPathViolation[],
  allowlist: readonly SystemPrincipalAllowance[] = SYSTEM_PRINCIPAL_ALLOWLIST,
  allowedFiles: readonly string[] = SYSTEM_PRINCIPAL_ALLOWED_FILES,
): RequestPathViolation[] {
  if (allowedFiles.includes(file)) return [];
  const unused = allowlist.filter((a) => a.file === file);
  return violations.filter((v) => {
    const i = unused.findIndex((a) => v.snippet.includes(a.snippet));
    if (i < 0) return true;
    unused.splice(i, 1);
    return false;
  });
}

const CLIENT_MODULE = /(^|\/)prisma-client(\.ts|\.js)?$|^@prisma\/client(\/|$)/;

/**
 * Blank out comments (string-aware), preserving length and newlines. With
 * `blankStrings`, string and template literal contents are blanked too, so
 * prose in a description (`"... ?accountId= ..."`) cannot trip a token scan.
 */
function stripComments(src: string, blankStrings = false): string {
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
          out += blankStrings ? " " : (src[i] as string);
          i++;
        }
        const ch = src[i] ?? "";
        out += blankStrings && ch !== "\n" ? " " : ch;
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

function lineTextAt(src: string, index: number): string {
  const start = src.lastIndexOf("\n", index) + 1;
  const end = src.indexOf("\n", index);
  return src.slice(start, end < 0 ? undefined : end).trim();
}

function lineOf(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (src[i] === "\n") line++;
  return line;
}

/** Value (non-type) specifier names of an import clause, or null if it has none. */
function valueSpecifiers(clause: string): string[] {
  const c = clause.trim();
  if (/^type\s/.test(c)) return [];
  const names: string[] = [];
  const braces = c.match(/\{([\s\S]*)\}/);
  const outside = c
    .replace(/\{[\s\S]*\}/, "")
    .replace(/,/g, " ")
    .trim();
  if (outside) names.push(outside.replace(/^\*\s+as\s+/, "")); // default / namespace
  if (braces) {
    for (const raw of (braces[1] as string).split(",")) {
      const s = raw.trim();
      if (!s || /^type\s/.test(s)) continue;
      names.push(s.split(/\s+as\s+/)[0] as string);
    }
  }
  return names;
}

export function scanRouteSource(source: string): RouteViolation[] {
  const src = stripComments(source);
  const out: RouteViolation[] = [];

  const importRe = /\bimport\s+([\s\S]*?)\s+from\s+(["'])([^"']+)\2/g;
  for (let m = importRe.exec(src); m; m = importRe.exec(src)) {
    const clause = m[1] as string;
    const spec = m[3] as string;
    // A clause cannot contain a quote; if it does the lazy match swallowed an
    // unrelated statement, so skip it (the real import is matched separately).
    if (/["'`;]/.test(clause)) continue;
    const values = valueSpecifiers(clause);
    if (values.length === 0) continue;
    if (CLIENT_MODULE.test(spec)) {
      out.push({
        kind: "prisma-client-import",
        line: lineOf(src, m.index),
        detail: `value import from "${spec}"`,
        snippet: lineTextAt(src, m.index),
      });
    } else if (values.includes("PrismaClient")) {
      out.push({
        kind: "prisma-client-import",
        line: lineOf(src, m.index),
        detail: `value import of PrismaClient from "${spec}"`,
        snippet: lineTextAt(src, m.index),
      });
    }
  }

  const dynRe = /\bimport\(\s*(["'])([^"']+)\1\s*\)/g;
  for (let m = dynRe.exec(src); m; m = dynRe.exec(src)) {
    if (CLIENT_MODULE.test(m[2] as string)) {
      out.push({
        kind: "prisma-client-import",
        line: lineOf(src, m.index),
        detail: `dynamic import of "${m[2]}"`,
        snippet: lineTextAt(src, m.index),
      });
    }
  }

  const throwRe = /\bnew\s+ForbiddenError\b/g;
  for (let m = throwRe.exec(src); m; m = throwRe.exec(src)) {
    out.push({
      kind: "forbidden-error",
      line: lineOf(src, m.index),
      detail: "constructs ForbiddenError in a route",
      snippet: lineTextAt(src, m.index),
    });
  }

  // accountId stamping or resolution (one violation per line): a call to a
  // route-side account resolver, reading the account off the context or query,
  // assigning or deleting `.accountId` on a record, or binding a local
  // `accountId`. Strings are blanked for the token forms (so prose in a route
  // description cannot trip them) but kept for the `get("accountId")` forms.
  const code = stripComments(source, true);
  const seen = new Set<number>();
  const flag = (index: number) => {
    const line = lineOf(code, index);
    if (seen.has(line)) return;
    seen.add(line);
    out.push({
      kind: "account-id",
      line,
      detail: "stamps or resolves accountId in a route",
      snippet: lineTextAt(source, index),
    });
  };
  const tokenForms = [
    /\b(?:resolveWriteAccountId|resolveAccountScope)\s*\(/g,
    /\.accountId\s*=(?!=)/g,
    /\bdelete\s+[\w.]+\.accountId\b/g,
    /\b(?:const|let)\s+accountId\b/g,
  ];
  for (const re of tokenForms) {
    for (let m = re.exec(code); m; m = re.exec(code)) flag(m.index);
  }
  const keyed = /\.\s*(?:get|query)\(\s*(["'])accountId\1\s*\)/g;
  for (let m = keyed.exec(src); m; m = keyed.exec(src)) flag(m.index);

  return out.sort((a, b) => a.line - b.line);
}

/**
 * A service takes its Principal as a required first argument. An optional
 * (`principal?: Principal`), nullable, or defaulted `principal` parameter would
 * let a caller skip the access check.
 */
export function scanServiceSource(source: string): ServiceViolation[] {
  const src = stripComments(source, true);
  const out: ServiceViolation[] = [];
  const re =
    /\bprincipal\s*\?\s*:|\bprincipal\s*:\s*Principal\s*(?:\|\s*(?:undefined|null)\b|=)/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    out.push({
      kind: "optional-principal",
      line: lineOf(src, m.index),
      detail: "optional, nullable or defaulted principal parameter",
      snippet: lineTextAt(source, m.index),
    });
  }
  return out;
}

/** `SYSTEM_PRINCIPAL` named in request-path code (comments and strings ignored). */
export function scanRequestPathSource(source: string): RequestPathViolation[] {
  const src = stripComments(source, true);
  const out: RequestPathViolation[] = [];
  const re = /\bSYSTEM_PRINCIPAL\b/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    out.push({
      kind: "system-principal",
      line: lineOf(src, m.index),
      detail: "request-path code names the unrestricted SYSTEM_PRINCIPAL",
      snippet: lineTextAt(source, m.index),
    });
  }
  return out;
}
