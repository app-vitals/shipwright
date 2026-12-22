/**
 * metrics/src/layering-guard.ts
 *
 * Pure, source-text scanner behind `layering-guard.unit.test.ts` for the metrics route handlers.
 * It encodes the handler half of the "Layering rule" in docs/architecture.md:
 * a handler is a thin adapter, so it must not
 *
 *  1. construct `ForbiddenError` (an access rule belongs in a policy or
 *     service module),
 *  2. answer a literal `403` itself (the same rule, spelled as a response:
 *     `c.json(body, 403)`, `{ status: 403 }` or `c.status(403)`), nor
 *  3. reach the database directly: a value import of a Prisma client module or
 *     `PrismaClient`, or a call such as `prisma.model.findMany(...)` /
 *     `prisma.$transaction(...)`.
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
  | "prisma-access";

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
 * Reviewed exceptions. These are the metrics auth middleware (who may call the
 * service at all) and the dashboard page's owner-role gate, not an access rule
 * inside a data handler. Each entry excuses exactly `count` (default 1)
 * occurrences. Keep this list
 * small: a new entry needs a reason a reviewer accepts, and a stale entry
 * fails the guard.
 */
export const HANDLER_ALLOWLIST: readonly HandlerAllowance[] = [
  {
    file: "api.ts",
    kind: "forbidden-error",
    snippet: 'throw new ForbiddenError("No authenticated caller")',
    reason:
      "assertMetricsCaller is the route-group auth check (caller present), shared by every metrics route; it is middleware, not a per-handler rule.",
  },
  {
    file: "api.ts",
    kind: "forbidden-error",
    snippet: 'caller.scope !== "*") throw new ForbiddenError("Forbidden")',
    reason:
      "assertMetricsCaller: only a platform-scope key may read metrics; the gate for the whole route group.",
  },
  {
    file: "api.ts",
    kind: "forbidden-response",
    snippet: "return c.json({ error: err.message }, 403)",
    reason:
      "Combined auth middleware maps an account-selection ApiError to a 403 before any handler runs.",
  },
  {
    file: "api.ts",
    kind: "forbidden-response",
    snippet: '{ error: "Forbidden" }, 403',
    reason:
      "Combined auth middleware refuses a non-platform bearer key before any handler runs.",
  },
  {
    file: "api.ts",
    kind: "forbidden-response",
    snippet: "status: 403,",
    reason:
      "Dashboard page: with METRICS_REQUIRE_OWNER_ROLE on, a non-owner session gets the member dashboard rendered with a 403 status. It is the page-level role gate for the HTML dashboard, not a data-access rule; moving it out of the page handler is follow-up work.",
  },
];

/** Source files the guard holds to the rule (relative to `metrics/src`). */
export const HANDLER_FILES: readonly string[] = ["api.ts", "export-routes.ts"];

const PRISMA_MODULE = /prisma/i;
/** A literal 403 answer: `c.json(body, 403)`, `{ status: 403 }`, `c.status(403)`. */
const FORBIDDEN_RESPONSE =
  /,\s*403\s*\)|\bstatus\s*:\s*403\b|\.\s*status\s*\(\s*403\s*\)/g;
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
    const i = allowlist.findIndex((a, j) => (left[j] as number) > 0 && matches(file, a, v));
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
