/**
 * plugins/shipwright/scripts/pattern-structural-detectors.ts
 *
 * Source-text detectors for `enforce` patterns that need no language server:
 *
 *  - `single-home`: a named symbol (`detector.symbol`) or declaration shape
 *    (`detector.shape`, a regex source) may be defined only in the canonical
 *    home (`detector.home`, else the pattern's `canonical_home`). A second
 *    definition elsewhere is a violation; imports and re-exports are not.
 *  - `required-parameter`: functions or methods whose name matches
 *    `detector.function` (a glob) must declare `detector.parameter` with no
 *    default, optional marker or `undefined`/`null` union. Set
 *    `detector.require_present: true` to also flag functions missing it.
 *
 * Violations share the shape of the other detectors (file, line, snippet,
 * pattern id; ordered by file, line, snippet). Comments and string contents
 * are blanked first so prose cannot trip or hide a violation. Self-contained
 * so it runs from the plugin cache install.
 */

import type { Pattern } from "./patterns.ts";

export interface Violation {
  patternId: string;
  file: string;
  line: number;
  /** Trimmed source line. */
  snippet: string;
}

export interface SourceFile {
  /** Repo-relative, forward-slash path. */
  path: string;
  content: string;
}

type DetectorPattern = Pick<Pattern, "id" | "detector" | "paths"> & {
  canonical_home?: string;
};

export const STRUCTURAL_DETECTOR_TYPES = [
  "single-home",
  "required-parameter",
] as const;

/** True when a `/` after `out` is in operand position (starts a regex literal). */
function regexAllowed(out: string): boolean {
  const t = out.trimEnd();
  if (t === "") return true;
  const last = t[t.length - 1] as string;
  if ("(,=:[!&|?{};+-*%<>~^".includes(last)) return true;
  return /(?:^|[^\w$.])(?:return|typeof|case|in|of|void|delete|throw|yield|await)$/.test(
    t,
  );
}

/** Index just past the regex literal starting at `start`, or -1 if none on this line. */
function regexEnd(src: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < src.length; i++) {
    const c = src[i];
    if (c === "\n") return -1;
    if (c === "\\") i++;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      let j = i + 1;
      while (/[a-z]/i.test(src[j] ?? "")) j++;
      return j;
    }
  }
  return -1;
}

/**
 * Blank comments and string/template contents, preserving length and newlines.
 * `keepInterpolations` leaves the code inside template `${...}` readable.
 */
export function blank(src: string, keepInterpolations = false): string {
  let out = "";
  let i = 0;
  const pad = (c: string) => (c === "\n" ? "\n" : " ");
  // Braces open inside each enclosing `${`, innermost last.
  const interpolations: number[] = [];
  // Blank template text from `i` to past the closing backtick or the next `${`.
  const templateText = () => {
    while (i < src.length) {
      if (src[i] === "`") {
        out += "`";
        i++;
        return;
      }
      if (src[i] === "$" && src[i + 1] === "{") {
        out += "${";
        i += 2;
        interpolations.push(0);
        return;
      }
      if (src[i] === "\\") {
        out += " ";
        i++;
      }
      out += pad(src[i] ?? "");
      i++;
    }
  };
  while (i < src.length) {
    const c = src[i] as string;
    const n = src[i + 1];
    const depth = interpolations.at(-1);
    if (keepInterpolations && c === "`") {
      out += c;
      i++;
      templateText();
    } else if (depth !== undefined && c === "}" && depth === 0) {
      interpolations.pop();
      out += c;
      i++;
      templateText();
    } else if (depth !== undefined && (c === "{" || c === "}")) {
      interpolations[interpolations.length - 1] = depth + (c === "{" ? 1 : -1);
      out += c;
      i++;
    } else if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") {
        out += " ";
        i++;
      }
    } else if (c === "/" && n === "*") {
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        out += pad(src[i] as string);
        i++;
      }
      out += "  ";
      i += 2;
    } else if (c === "/" && regexAllowed(out) && regexEnd(src, i) > 0) {
      const end = regexEnd(src, i);
      out += "/";
      for (let j = i + 1; j < end - 1; j++) out += " ";
      out += "/";
      i = end;
    } else if (c === '"' || c === "'" || c === "`") {
      out += c;
      i++;
      while (i < src.length && src[i] !== c && (c === "`" || src[i] !== "\n")) {
        if (src[i] === "\\") {
          out += " ";
          i++;
        }
        out += pad(src[i] ?? "");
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

export const matchesAny = (globs: string[], path: string): boolean =>
  globs.some((g) => new Bun.Glob(g).match(path));

function strings(p: DetectorPattern, key: string, fallback?: string): string[] {
  const v = p.detector[key] ?? fallback;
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

export function sortViolations(v: Violation[]): Violation[] {
  return v.sort(
    (a, b) =>
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      a.line - b.line ||
      (a.snippet < b.snippet ? -1 : a.snippet > b.snippet ? 1 : 0),
  );
}

/** Line number and trimmed ORIGINAL text of the line holding `index`. */
export function locate(original: string, index: number) {
  const start = original.lastIndexOf("\n", index - 1) + 1;
  const end = original.indexOf("\n", index);
  let line = 1;
  for (let i = 0; i < start; i++) if (original[i] === "\n") line++;
  return {
    line,
    snippet: original.slice(start, end < 0 ? undefined : end).trim(),
  };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Regex source matching a declaration of `name` (not an import or re-export). */
function declarationRe(name: string): string {
  const n = escapeRe(name);
  return [
    `\\b(?:function\\s*\\*?|class|interface|enum|const|let|var)\\s+${n}\\b`,
    `\\btype\\s+${n}\\s*[<=]`,
  ].join("|");
}

/** `single-home`: flag definitions of the symbol/shape outside its home. */
export function detectSingleHome(
  p: DetectorPattern,
  files: SourceFile[],
): Violation[] {
  const symbol = p.detector.symbol;
  const shape = p.detector.shape;
  if (typeof symbol === "string" && symbol !== "" && shape === undefined) {
    // ok
  } else if (
    typeof shape === "string" &&
    shape !== "" &&
    symbol === undefined
  ) {
    // ok
  } else {
    throw new Error(
      `${p.id}: detector: exactly one of symbol or shape is required`,
    );
  }
  const re = new RegExp(
    typeof symbol === "string" ? declarationRe(symbol) : (shape as string),
    "g",
  );
  const home = strings(p, "home", p.canonical_home);
  const out: Violation[] = [];
  for (const f of files) {
    if (!matchesAny(p.paths, f.path) || matchesAny(home, f.path)) continue;
    const seen = new Set<number>();
    for (const m of blank(f.content).matchAll(re)) {
      const { line, snippet } = locate(f.content, m.index ?? 0);
      if (seen.has(line)) continue;
      seen.add(line);
      out.push({ patternId: p.id, file: f.path, line, snippet });
    }
  }
  return sortViolations(out);
}

const NOT_FUNCTIONS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "typeof",
  "new",
  "await",
  "function",
  "super",
]);

/** Index of the `)` matching the `(` at `open`, or -1. */
export function matchParen(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Split a parameter list at top-level commas; returns [text, offset] pairs. */
function splitParams(code: string, from: number, to: number) {
  const parts: [string, number][] = [];
  let depth = 0;
  let start = from;
  for (let i = from; i < to; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{" || c === "<") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === ">" && code[i - 1] !== "=") depth--;
    else if (c === "," && depth === 0) {
      parts.push([code.slice(start, i), start]);
      start = i + 1;
    }
  }
  if (code.slice(start, to).trim()) parts.push([code.slice(start, to), start]);
  return parts;
}

/** True when what follows the `)` at `close` makes this a declaration, not a call. */
function isDeclarationTail(code: string, close: number): boolean {
  const tail = code.slice(close + 1, close + 400);
  return /^\s*(?::[^;{}=]*?)?\s*(?:\{|=>)/.test(tail.replace(/=>\s*$/, "=>"));
}

const OBJECT = "{object";

/** Classify the `{` at `at`: OBJECT for an object literal, else "{" (block/type/class). */
function braceKind(code: string, at: number, stack: string[]): string {
  const before = code.slice(Math.max(0, at - 200), at);
  if (/\btype\s+[\w$]+\s*(?:<[^=]*?>)?\s*=\s*$/.test(before)) return "{";
  if (/(?:[=(,[?]|\breturn)\s*$/.test(before)) return OBJECT;
  // A nested `key: {` inherits object-ness from its enclosing literal.
  if (/:\s*$/.test(before) && stack[stack.length - 1] === OBJECT) return OBJECT;
  return "{";
}

const PARAM_RE =
  /^\s*(?:(?:public|private|protected|readonly|override)\s+)*(?:\.\.\.)?([A-Za-z_$][\w$]*)\s*(\?)?\s*(?::([^=]*))?(=)?/;

/** `required-parameter`: flag optional, nullable or defaulted forms of the parameter. */
export function detectRequiredParameter(
  p: DetectorPattern,
  files: SourceFile[],
): Violation[] {
  const globs = strings(p, "function");
  const param = p.detector.parameter;
  if (typeof param !== "string" || param === "")
    throw new Error(`${p.id}: detector.parameter: required parameter name`);
  const requirePresent = p.detector.require_present === true;
  // `name(`, `name = [async] [function [id]] (`, `name: Type = …(` (typed
  // const/property), or `name: (` (group 2; object property or function type).
  const nameRe =
    /(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*(?:<[^()]*?>)?\s*(?:(?::[^=;(){}]*?)?=\s*(?:async\s*)?(?:function\b\s*\*?\s*(?:[A-Za-z_$][\w$]*\s*)?)?(?:<[^()]*?>\s*)?|(:)\s*(?:async\s*)?(?:<[^()]*?>\s*)?)?\(/g;
  const out: Violation[] = [];
  for (const f of files) {
    if (!matchesAny(p.paths, f.path)) continue;
    const code = blank(f.content);
    const seen = new Set<number>();
    const stack: string[] = [];
    let scanned = 0;
    for (const m of code.matchAll(nameRe)) {
      const name = m[1] as string;
      const nameAt = (m.index ?? 0) + m[0].indexOf(name);
      for (; scanned < nameAt; scanned++) {
        const ch = code[scanned] as string;
        if (ch === "{") stack.push(braceKind(code, scanned, stack));
        else if ("([".includes(ch)) stack.push(ch);
        else if (")]}".includes(ch)) stack.pop();
      }
      if (NOT_FUNCTIONS.has(name) || !matchesAny(globs, name)) continue;
      const sep = /[:=]\s*(?:async\s*)?(?:<[^()]*?>\s*)?\($/.test(m[0]);
      // `ident: (` is a declaration only as an object-literal property; in a
      // parameter list, interface, type literal, class body or `let x:`
      // annotation it is a function type. `type X = (` is one too.
      if (m[2] && stack[stack.length - 1] !== OBJECT) continue;
      if (sep && /\btype\s+$/.test(code.slice(0, nameAt))) continue;
      const open = (m.index ?? 0) + m[0].length - 1;
      const close = matchParen(code, open);
      if (close < 0 || !isDeclarationTail(code, close)) continue;
      let found = false;
      for (const [text, offset] of splitParams(code, open + 1, close)) {
        const pm = PARAM_RE.exec(text);
        if (!pm || pm[1] !== param) continue;
        found = true;
        const [, , optional, type, defaulted] = pm;
        const nullable =
          type !== undefined &&
          /\|\s*(?:undefined|null)\b|\b(?:undefined|null)\s*\|/.test(type);
        if (!optional && !defaulted && !nullable) continue;
        const at = offset + text.indexOf(param);
        const { line, snippet } = locate(f.content, at);
        if (seen.has(at)) continue;
        seen.add(at);
        out.push({ patternId: p.id, file: f.path, line, snippet });
      }
      if (!found && requirePresent) {
        const { line, snippet } = locate(f.content, m.index ?? 0);
        out.push({ patternId: p.id, file: f.path, line, snippet });
      }
    }
  }
  return sortViolations(out);
}

export function runStructuralDetector(
  p: DetectorPattern,
  files: SourceFile[],
): Violation[] {
  switch (p.detector.type) {
    case "single-home":
      return detectSingleHome(p, files);
    case "required-parameter":
      return detectRequiredParameter(p, files);
    default:
      throw new Error(`${p.id}: unknown detector type ${p.detector.type}`);
  }
}
