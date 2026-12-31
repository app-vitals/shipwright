/**
 * plugins/shipwright/scripts/pattern-detectors.ts
 *
 * Built-in detectors for `enforce` patterns: `import-boundary`,
 * `forbidden-pattern` and `forbidden-path`. Each returns violations with
 * file, line, snippet and pattern id, ordered by file, line, snippet.
 * Baseline matching uses file plus snippet, never the line number.
 * Option semantics: references/patterns-schema.md.
 *
 * In JS/TS files comments are blanked before text matching (same rule as
 * task-store/src/layering-guard.ts) so prose can neither trip nor hide a
 * violation; other files are matched raw, since JS comment and quote rules
 * misread `https://` or an apostrophe in shell, YAML or Markdown.
 * Self-contained so it runs from the plugin cache install.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { Pattern } from "./patterns.ts";

export interface Violation {
  patternId: string;
  file: string;
  line: number;
  /** Trimmed source line (the file path for forbidden-path). */
  snippet: string;
}

export interface SourceFile {
  /** Repo-relative, forward-slash path. */
  path: string;
  content: string;
}

type DetectorPattern = Pick<Pattern, "id" | "detector" | "paths">;

export const DETECTOR_TYPES = [
  "import-boundary",
  "forbidden-pattern",
  "forbidden-path",
] as const;

/** Blank comments (string-aware), preserving length and newlines. */
export function stripComments(src: string): string {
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
          out += src[i];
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

const JS_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

/** True when JS comment/quote rules apply to `path`. */
export const isJsLike = (path: string): boolean => JS_EXT.test(path);

const matchesAny = (globs: string[], path: string): boolean =>
  globs.some((g) => new Bun.Glob(g).match(path));

function stringList(
  p: DetectorPattern,
  key: string,
  required: boolean,
): string[] {
  const v = p.detector[key];
  if (v === undefined && !required) return [];
  const list = typeof v === "string" ? [v] : v;
  if (
    !Array.isArray(list) ||
    list.length === 0 ||
    list.some((x) => typeof x !== "string" || x.trim() === "")
  )
    throw new Error(
      `${p.id}: detector.${key}: must be a non-empty string or list of strings`,
    );
  return list as string[];
}

function sortViolations(v: Violation[]): Violation[] {
  return v.sort(
    (a, b) =>
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      a.line - b.line ||
      (a.snippet < b.snippet ? -1 : a.snippet > b.snippet ? 1 : 0),
  );
}

function lineStart(src: string, index: number): number {
  return src.lastIndexOf("\n", index - 1) + 1;
}

/** Line number and trimmed ORIGINAL text of the line holding `index`. */
function locate(original: string, index: number) {
  const start = lineStart(original, index);
  const end = original.indexOf("\n", index);
  let line = 1;
  for (let i = 0; i < start; i++) if (original[i] === "\n") line++;
  return {
    line,
    snippet: original.slice(start, end < 0 ? undefined : end).trim(),
  };
}

/**
 * A detector option holding a list of non-blank strings; absent means empty.
 * An empty list is valid: with `detector.replace`, it clears a default's list.
 */
function optionalList(p: DetectorPattern, key: string): string[] {
  const v = p.detector[key];
  if (v === undefined) return [];
  if (
    !Array.isArray(v) ||
    v.some((x) => typeof x !== "string" || x.trim() === "")
  )
    throw new Error(
      `${p.id}: detector.${key}: must be a list of non-empty strings`,
    );
  return v as string[];
}

/** Compile a detector option as a regex, naming the pattern and option on error. */
function compileRegex(
  p: DetectorPattern,
  key: string,
  source: unknown,
  flags = "",
): RegExp {
  if (typeof source !== "string" || source === "")
    throw new Error(`${p.id}: detector.${key}: required regex string`);
  try {
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- taking a regex is the feature: the source comes from the pattern files of the plugin or the checked repo, written by maintainers
    return new RegExp(source, flags);
  } catch (e) {
    throw new Error(`${p.id}: detector.${key}: ${(e as Error).message}`);
  }
}

/** `detector.exclude` globs: files no detector of this pattern reads. */
export const excludeGlobs = (p: DetectorPattern): string[] =>
  optionalList(p, "exclude");

/**
 * `forbidden-pattern`: `detector.pattern` (regex source) matched in
 * comment-stripped text for JS/TS files, raw text otherwise. A match on a
 * line matching any `detector.allow` regex is skipped.
 */
export function detectForbiddenPattern(
  p: DetectorPattern,
  files: SourceFile[],
): Violation[] {
  const source = p.detector.pattern;
  if (typeof source !== "string" || source === "")
    throw new Error(`${p.id}: detector.pattern: required regex string`);
  const flags = typeof p.detector.flags === "string" ? p.detector.flags : "";
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- taking a regex is the feature: the source comes from the pattern files of the plugin or the checked repo, written by maintainers
  const re = new RegExp(source, `${flags.replace(/[gy]/g, "")}g`);
  const allow = optionalList(p, "allow").map((a) =>
    compileRegex(p, "allow", a),
  );
  const out: Violation[] = [];
  for (const f of files) {
    if (!matchesAny(p.paths, f.path)) continue;
    const code = isJsLike(f.path) ? stripComments(f.content) : f.content;
    const seen = new Set<number>();
    for (const m of code.matchAll(re)) {
      const { line, snippet } = locate(f.content, m.index ?? 0);
      if (seen.has(line) || allow.some((a) => a.test(snippet))) continue;
      seen.add(line);
      out.push({ patternId: p.id, file: f.path, line, snippet });
    }
  }
  return sortViolations(out);
}

const IMPORT_RES = [
  // import x from "m" / import {a} from "m" / export ... from "m" (multi-line ok)
  /\b(?:import|export)\b(?!\s*\()[^;'"`]*?\bfrom\s*["']([^"']+)["']/g,
  // import "m"
  /\bimport\s*["']([^"']+)["']/g,
  // import("m") / require("m")
  /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g,
];

/** Strip `import type` / `export type` statements' targets: erased at runtime. */
function isTypeOnly(code: string, index: number): boolean {
  return /^\s*(?:import|export)\s+type\s/.test(code.slice(index));
}

/**
 * `import-boundary`: files under `paths` may not import a specifier matching
 * `detector.from` (globs over the specifier, or over the specifier resolved
 * against the importing file). `detector.allow_type_imports: true` ignores
 * `import type`.
 */
export function detectImportBoundary(
  p: DetectorPattern,
  files: SourceFile[],
): Violation[] {
  const from = stringList(p, "from", true);
  const allowTypes = p.detector.allow_type_imports === true;
  const out: Violation[] = [];
  for (const f of files) {
    if (!matchesAny(p.paths, f.path)) continue;
    const code = stripComments(f.content);
    const seen = new Set<string>();
    for (const re of IMPORT_RES) {
      for (const m of code.matchAll(re)) {
        const spec = m[1] as string;
        const at = m.index ?? 0;
        if (allowTypes && isTypeOnly(code, at)) continue;
        const resolved = spec.startsWith(".")
          ? posix.normalize(posix.join(posix.dirname(f.path), spec))
          : spec;
        const candidates = [spec, resolved];
        if (!candidates.some((c) => matchesAny(from, c))) continue;
        // Report on the line carrying the module string.
        const specAt = at + m[0].lastIndexOf(spec);
        const { line, snippet } = locate(f.content, specAt);
        const key = `${line}:${spec}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ patternId: p.id, file: f.path, line, snippet });
      }
    }
  }
  return sortViolations(out);
}

/** `forbidden-path`: every file matching `paths` is a violation (snippet = path). */
export function detectForbiddenPath(
  p: DetectorPattern,
  files: SourceFile[],
): Violation[] {
  return sortViolations(
    files
      .filter((f) => matchesAny(p.paths, f.path))
      .map((f) => ({
        patternId: p.id,
        file: f.path,
        line: 1,
        snippet: f.path,
      })),
  );
}

export function runDetector(
  p: DetectorPattern,
  files: SourceFile[],
): Violation[] {
  switch (p.detector.type) {
    case "import-boundary":
      return detectImportBoundary(p, files);
    case "forbidden-pattern":
      return detectForbiddenPattern(p, files);
    case "forbidden-path":
      return detectForbiddenPath(p, files);
    default:
      throw new Error(`${p.id}: unknown detector type ${p.detector.type}`);
  }
}

const SKIP_DIRS = new Set([".git", "node_modules"]);

/** Walk `root` for repo-relative file paths, skipping `.git` and `node_modules`. */
export function listFiles(root: string, dir = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) out.push(...listFiles(root, rel));
    } else if (e.isFile()) out.push(rel);
  }
  return out.sort();
}

/**
 * Read the files the pattern applies to: `paths` minus `detector.exclude`, for
 * every detector type (forbidden-path needs no content).
 */
export function loadSourceFiles(
  root: string,
  p: DetectorPattern,
): SourceFile[] {
  const textual = p.detector.type !== "forbidden-path";
  const exclude = excludeGlobs(p);
  return listFiles(root)
    .filter((path) => matchesAny(p.paths, path) && !matchesAny(exclude, path))
    .map((path) => ({
      path,
      content: textual ? readFileSync(join(root, path), "utf8") : "",
    }));
}

/** Run one pattern against a repo checkout. */
export function runPattern(root: string, p: DetectorPattern): Violation[] {
  return runDetector(p, loadSourceFiles(root, p));
}
