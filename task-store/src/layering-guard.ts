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

export type RouteViolationKind = "prisma-client-import" | "forbidden-error";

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

/** Violations of `file` not covered by a per-occurrence allowance. */
export function unallowedViolations(
  file: string,
  violations: readonly RouteViolation[],
  allowlist: readonly ForbiddenErrorAllowance[] = FORBIDDEN_ERROR_ALLOWLIST,
): RouteViolation[] {
  return violations.filter(
    (v) =>
      !(
        v.kind === "forbidden-error" &&
        allowlist.some((a) => a.file === file && v.snippet.includes(a.snippet))
      ),
  );
}

const CLIENT_MODULE = /(^|\/)prisma-client(\.ts|\.js)?$|^@prisma\/client(\/|$)/;

/** Blank out comments (string-aware), preserving length and newlines. */
function stripComments(src: string): string {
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
          out += src[i] as string;
          i++;
        }
        out += src[i] ?? "";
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

  return out.sort((a, b) => a.line - b.line);
}
