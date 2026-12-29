/**
 * plugins/shipwright/scripts/pattern-security-detectors.ts
 *
 * Source-text detectors behind the default security patterns:
 *
 *  - `route-auth`: default-deny. Every Hono/Express/zod-openapi style route
 *    registration must carry a guard, sit after a guarding `use()`, be on the
 *    declared `public` allowlist or live in a file listed in
 *    `mounted_behind_auth`.
 *  - `secret-comparison`: secrets are not compared with `==` / `===`.
 *  - `secret-logging`: log calls do not receive secret-named values.
 *
 * Allowlists come from the pattern's `detector` options, never from here.
 * Option semantics: references/patterns-schema.md. Comments and string
 * contents are blanked first (template interpolations stay readable), then
 * the code is tokenized; there is no type information, so names and shapes
 * decide. Self-contained so it runs from the plugin cache install.
 */

import {
  compileRegex,
  optionalList,
  type SourceFile,
  type Violation,
} from "./pattern-detectors.ts";
import {
  blank,
  locate,
  matchesAny,
  sortViolations,
} from "./pattern-structural-detectors.ts";
import type { Pattern } from "./patterns.ts";

type DetectorPattern = Pick<Pattern, "id" | "detector" | "paths">;

export const SECURITY_DETECTOR_TYPES = [
  "route-auth",
  "secret-comparison",
  "secret-logging",
] as const;

// ─── Tokens ──────────────────────────────────────────────────────────────────

type Kind = "id" | "str" | "num" | "punct";

interface Token {
  v: string;
  kind: Kind;
  start: number;
  end: number;
}

/** Template literals become a `«`…`»` pair; each `${…}` inside a `(`…`)` pair. */
const TOKEN_RE =
  /\s+|("[^"\n]*"?|'[^'\n]*'?)|([A-Za-z_$#][\w$]*)|(\d[\w.]*)|(\.\.\.|===|!==|\?\?|\?\.(?!\d)|=>|&&|\|\||==|!=|>=|<=|[^\s])/y;

interface Source {
  original: string;
  code: string;
  tokens: Token[];
  /** Index of the matching bracket for every bracket token. */
  match: Map<number, number>;
  /** Opener of the innermost bracket pair around each token, else -1. */
  parent: number[];
}

function tokenize(original: string): Source {
  const code = blank(original, true);
  const tokens: Token[] = [];
  const push = (v: string, kind: Kind, start: number, end: number) =>
    tokens.push({ v, kind, start, end });
  // Braces open inside each enclosing `${`, innermost last.
  const interpolations: number[] = [];
  let i = 0;
  const templateText = () => {
    while (i < code.length && code[i] !== "`") {
      if (code[i] === "$" && code[i + 1] === "{") {
        push("(", "punct", i, i + 2);
        interpolations.push(0);
        i += 2;
        return;
      }
      i++;
    }
    push("»", "punct", i, i + 1);
    i++;
  };
  while (i < code.length) {
    const c = code[i] as string;
    const depth = interpolations.at(-1);
    if (c === "`") {
      push("«", "punct", i, i + 1);
      i++;
      templateText();
      continue;
    }
    if (depth !== undefined && c === "}" && depth === 0) {
      interpolations.pop();
      push(")", "punct", i, i + 1);
      i++;
      templateText();
      continue;
    }
    if (depth !== undefined && (c === "{" || c === "}"))
      interpolations[interpolations.length - 1] = depth + (c === "{" ? 1 : -1);
    TOKEN_RE.lastIndex = i;
    const m = TOKEN_RE.exec(code);
    if (!m) {
      i++;
      continue;
    }
    const kind: Kind | undefined = m[1]
      ? "str"
      : m[2]
        ? "id"
        : m[3]
          ? "num"
          : m[4]
            ? "punct"
            : undefined;
    if (kind) push(m[0], kind, i, TOKEN_RE.lastIndex);
    i = TOKEN_RE.lastIndex;
  }

  const match = new Map<number, number>();
  const open: number[] = [];
  const pairs: Record<string, string> = {
    ")": "(",
    "]": "[",
    "}": "{",
    "»": "«",
  };
  tokens.forEach((t, at) => {
    if (t.kind !== "punct") return;
    if ("([{«".includes(t.v)) open.push(at);
    else if (pairs[t.v]) {
      const from = open.at(-1);
      if (from === undefined || tokens[from]?.v !== pairs[t.v]) return;
      open.pop();
      match.set(from, at);
      match.set(at, from);
    }
  });
  const around: number[] = [];
  const parent = tokens.map((_, at) => {
    const other = match.get(at) ?? at;
    if (other < at) around.pop();
    const out = around.at(-1) ?? -1;
    if (other > at) around.push(at);
    return out;
  });
  return { original, code, tokens, match, parent };
}

const at = (s: Source, i: number): string => s.tokens[i]?.v ?? "";
const isId = (s: Source, i: number) => s.tokens[i]?.kind === "id";
const isDot = (v: string) => v === "." || v === "?.";

/** The original text covered by tokens `from` to `to` (exclusive). */
const text = (s: Source, from: number, to: number) =>
  s.original.slice(s.tokens[from]?.start, s.tokens[to - 1]?.end);

/** Unquoted content of a string or template token at `i`. */
function literalText(s: Source, i: number): string | undefined {
  const t = s.tokens[i];
  if (t?.kind === "str") return s.original.slice(t.start + 1, t.end - 1);
  if (t?.v !== "«") return undefined;
  const close = s.match.get(i);
  if (close === undefined) return undefined;
  return s.original.slice(t.end, s.tokens[close]?.start);
}

/** Comma-separated argument token ranges of the call opened at `open`. */
function splitArgs(s: Source, open: number): [number, number][] {
  const close = s.match.get(open);
  if (close === undefined) return [];
  const out: [number, number][] = [];
  let from = open + 1;
  for (let i = from; i < close; i++) {
    const v = at(s, i);
    if ("([{«".includes(v) && s.match.has(i)) i = s.match.get(i) as number;
    else if (v === ",") {
      out.push([from, i]);
      from = i + 1;
    }
  }
  if (from < close) out.push([from, close]);
  return out;
}

const KEYWORDS = new Set([
  "return",
  "if",
  "while",
  "for",
  "switch",
  "case",
  "else",
  "typeof",
  "await",
  "yield",
  "throw",
  "new",
  "void",
  "delete",
  "in",
  "of",
]);

// ─── Expressions ─────────────────────────────────────────────────────────────

interface Primary {
  /** Index of the first token after the expression. */
  end: number;
  /** Last property, callee or header name; undefined for groups and literals. */
  final?: string;
  /** Token index of the `final` name. */
  finalAt: number;
  /** A string, number, plain template, null, undefined or boolean. */
  literal: boolean;
  /** Every callee name in the chain. */
  callees: string[];
  /** Argument list openers of the calls, set when the chain ends in a call. */
  calls: number[];
  /** Bracket opener when the expression starts with a group or template. */
  group?: number;
}

const LITERAL_IDS = new Set(["null", "undefined", "true", "false"]);
/** Methods that return (part of) their receiver's value. */
const PASSTHROUGH = new Set([
  "toString",
  "trim",
  "toLowerCase",
  "toUpperCase",
  "slice",
  "substring",
  "substr",
  "replace",
  "valueOf",
  "normalize",
  "concat",
  "at",
]);
/** Accessors whose string argument names the value. */
const ACCESSORS = new Set(["header", "get", "getHeader", "query", "param"]);

/** One operand with its postfix chain: `a.b?.["c"](d)!.e`. */
function primary(s: Source, i: number): Primary | undefined {
  const t = s.tokens[i];
  if (!t) return undefined;
  const out: Primary = {
    end: i + 1,
    finalAt: i,
    literal: false,
    callees: [],
    calls: [],
  };
  if (t.kind === "str" || t.kind === "num") out.literal = true;
  else if (t.kind === "id") {
    out.final = t.v;
    out.literal = LITERAL_IDS.has(t.v);
  } else if ("([{«".includes(t.v) && s.match.has(i)) {
    const close = s.match.get(i) as number;
    out.group = i;
    out.end = close + 1;
    out.literal =
      t.v === "«" &&
      !s.tokens.slice(i + 1, close).some((x) => x.v === "(" || x.v === ")");
  } else return undefined;

  let previous: string | undefined;
  for (let j = out.end; j < s.tokens.length; j = out.end) {
    const v = at(s, j);
    if (isDot(v) && isId(s, j + 1)) {
      previous = out.final;
      out.final = at(s, j + 1);
      out.finalAt = j + 1;
      out.calls = [];
      out.end = j + 2;
    } else if (v === "?." && (at(s, j + 1) === "(" || at(s, j + 1) === "[")) {
      out.end = j + 1;
      continue;
    } else if (v === "(" && s.match.has(j)) {
      const callee = out.final;
      if (callee) out.callees.push(callee);
      const arg = literalText(s, j + 1);
      if (callee && PASSTHROUGH.has(callee) && previous !== undefined) {
        out.final = previous;
      } else if (callee && ACCESSORS.has(callee) && arg !== undefined) {
        out.final = arg;
        out.finalAt = j + 1;
      }
      out.calls.push(j);
      out.end = (s.match.get(j) as number) + 1;
    } else if (v === "[" && s.match.has(j)) {
      const key = literalText(s, j + 1);
      if (key !== undefined && s.match.get(j) === j + 2) {
        previous = out.final;
        out.final = key;
        out.finalAt = j + 1;
        out.calls = [];
      }
      out.end = (s.match.get(j) as number) + 1;
    } else if (v === "!") out.end = j + 1;
    else break;
    out.literal = false;
  }
  return out;
}

/** Start of the postfix chain ending just before token `end`, or -1. */
function chainStart(s: Source, end: number): number {
  let j = end - 1;
  while (j >= 0) {
    const t = s.tokens[j] as Token;
    if (t.v === "!") j--;
    else if (t.v === ")" || t.v === "]") {
      const open = s.match.get(j);
      if (open === undefined) return -1;
      const before = s.tokens[open - 1];
      const applies =
        before !== undefined &&
        ((before.kind === "id" && !KEYWORDS.has(before.v)) ||
          [")", "]", "!", "?."].includes(before.v));
      if (!applies) return open;
      j = before.v === "?." ? open - 2 : open - 1;
    } else if (t.v === "»") return s.match.get(j) ?? -1;
    else if (t.kind === "punct") return -1;
    else if (isDot(at(s, j - 1)))
      j -= 2; // a member: continue with what it is on
    else return j;
  }
  return -1;
}

// ─── Secret names ────────────────────────────────────────────────────────────

const SECRET_WORDS =
  "token|secret|password|apikey|signature|hmac|digest|authorization|authheader|privatekey|credential";
const COMPARE_NAMES = `(?:${SECRET_WORDS})$`;
const LOG_NAMES = `(?:${SECRET_WORDS}|secrets|credentials|headers|cookie|cookies)$`;

const normalized = (name: string) => name.toLowerCase().replace(/[-_]/g, "");

interface NameRule {
  secret: (name: string) => boolean;
  allowed: (name: string) => boolean;
}

function nameRule(p: DetectorPattern, fallback: string): NameRule {
  const re = compileRegex(p, "names", p.detector.names ?? fallback, "i");
  const added = new Set(optionalList(p, "secret_names").map(normalized));
  const allow = new Set(optionalList(p, "allow").map(normalized));
  return {
    secret: (name) => {
      const n = normalized(name);
      return re.test(n) || added.has(n);
    },
    allowed: (name) => allow.has(normalized(name)),
  };
}

// ─── secret-comparison ───────────────────────────────────────────────────────

interface Operand {
  names: string[];
  literal: boolean;
  /** `typeof x` or `x.length`: the comparison is not about the value. */
  meta: boolean;
}

/** Secret-bearing names an operand term can evaluate to. */
function termNames(s: Source, term: Primary): string[] {
  if (term.final !== undefined) return [term.final];
  if (term.group === undefined) return [];
  const names: string[] = [];
  const close = s.match.get(term.group) as number;
  for (let i = term.group + 1; i < close; ) {
    const inner = primary(s, i);
    if (inner) {
      names.push(...termNames(s, inner));
      i = inner.end;
    } else i++;
  }
  return names;
}

/** Fold `+`-joined terms (and their prefixes) into one operand. */
function operand(s: Source, starts: number[]): Operand {
  const out: Operand = { names: [], literal: true, meta: false };
  for (const start of starts) {
    const term = primary(s, start);
    if (!term) {
      out.literal = false;
      continue;
    }
    if (at(s, start - 1) === "typeof") out.meta = true;
    if (term.final === "length") out.meta = true;
    if (!term.literal) {
      out.literal = false;
      out.names.push(...termNames(s, term));
    }
  }
  return out;
}

const PREFIXES = new Set(["await", "new", "typeof", "-", "+", "!"]);

/** Term starts of the operand to the right of the operator at `op`. */
function rightTerms(s: Source, op: number): number[] {
  const starts: number[] = [];
  let i = op + 1;
  for (;;) {
    while (PREFIXES.has(at(s, i))) i++;
    starts.push(i);
    const term = primary(s, i);
    if (!term || at(s, term.end) !== "+") return starts;
    i = term.end + 1;
  }
}

/** Term starts of the operand to the left of the operator at `op`. */
function leftTerms(s: Source, op: number): number[] {
  const starts: number[] = [];
  let end = op;
  for (;;) {
    const start = chainStart(s, end);
    if (start < 0) return starts;
    starts.push(start);
    let before = start - 1;
    while (PREFIXES.has(at(s, before)) && at(s, before) !== "+") before--;
    if (at(s, before) !== "+") return starts;
    end = before;
  }
}

const COMPARISONS = new Set(["===", "!==", "==", "!="]);

export function detectSecretComparison(
  p: DetectorPattern,
  files: SourceFile[],
): Violation[] {
  const rule = nameRule(p, COMPARE_NAMES);
  const out: Violation[] = [];
  for (const f of files) {
    if (!matchesAny(p.paths, f.path)) continue;
    const s = tokenize(f.content);
    const seen = new Set<number>();
    s.tokens.forEach((t, i) => {
      if (!COMPARISONS.has(t.v)) return;
      const left = operand(s, leftTerms(s, i));
      const right = operand(s, rightTerms(s, i));
      if (left.meta || right.meta || left.literal || right.literal) return;
      const names = [...left.names, ...right.names];
      if (names.some(rule.allowed) || !names.some(rule.secret)) return;
      const { line, snippet } = locate(f.content, t.start);
      if (seen.has(line)) return;
      seen.add(line);
      out.push({ patternId: p.id, file: f.path, line, snippet });
    });
  }
  return sortViolations(out);
}

// ─── secret-logging ──────────────────────────────────────────────────────────

interface Ref {
  name: string;
  token: number;
}

/** Skip prefixes and one operand; returns the next token index. */
function skipOperand(s: Source, i: number): number {
  while (PREFIXES.has(at(s, i))) i++;
  return primary(s, i)?.end ?? i;
}

/**
 * A name list matched against one identifier. A dotted or called entry could
 * never match, so it is an error rather than a rule that silently does nothing.
 */
function identifierList(p: DetectorPattern, key: string): string[] {
  const names = optionalList(p, key);
  const bad = names.find((name) => !/^[\w$#]+$/.test(name));
  if (bad !== undefined)
    throw new Error(
      `${p.id}: detector.${key}: "${bad}" must be a single identifier`,
    );
  return names;
}

/** Names whose values the tokens `from`..`to` would write out. */
function loggedNames(
  s: Source,
  from: number,
  to: number,
  safe: (callee: string) => boolean,
): Ref[] {
  const out: Ref[] = [];
  // Names of the current sub-expression; dropped if it turns out to be a condition.
  let segment: Ref[] = [];
  const flush = () => {
    out.push(...segment);
    segment = [];
  };
  let i = from;
  while (i < to) {
    const v = at(s, i);
    if (v === "," || v === ":" || v === ";") {
      flush();
      i++;
    } else if (v === "?" || v === "&&") {
      segment = [];
      i++;
    } else if (COMPARISONS.has(v) || v === ">=" || v === "<=") {
      segment = [];
      i = skipOperand(s, i + 1);
    } else if (v === "!" || v === "typeof") {
      i = skipOperand(s, i + 1);
    } else if (
      isId(s, i) &&
      at(s, i + 1) === ":" &&
      (at(s, i - 1) === "{" || at(s, i - 1) === ",")
    ) {
      i++; // an object key, not a value
    } else {
      const term = primary(s, i);
      if (!term) {
        i++;
        continue;
      }
      i = term.end;
      if (term.callees.some((c) => c === "Boolean" || safe(c))) continue;
      if (term.final !== undefined)
        segment.push({ name: term.final, token: term.finalAt });
      // Only a group the chain starts with, or the final calls, carry values.
      const groups =
        term.final === undefined && term.group !== undefined
          ? [term.group, ...term.calls]
          : term.calls;
      for (const open of groups)
        segment.push(
          ...loggedNames(s, open + 1, s.match.get(open) as number, safe),
        );
    }
  }
  flush();
  return out;
}

export function detectSecretLogging(
  p: DetectorPattern,
  files: SourceFile[],
): Violation[] {
  const rule = nameRule(p, LOG_NAMES);
  const loggerRe = compileRegex(
    p,
    "loggers",
    p.detector.loggers ?? "^(?:console|logger|log|\\w*Logger)$",
  );
  const loggerNames = new Set(identifierList(p, "logger_names"));
  const isLogger = (name: string) =>
    loggerRe.test(name) || loggerNames.has(name);
  const safeRe = compileRegex(
    p,
    "safe",
    p.detector.safe ?? "redact|mask|hash|fingerprint",
    "i",
  );
  const safeNames = new Set(
    identifierList(p, "safe_callees").map((c) => c.toLowerCase()),
  );
  const isSafe = (callee: string) =>
    safeRe.test(callee) || safeNames.has(callee.toLowerCase());
  const out: Violation[] = [];
  for (const f of files) {
    if (!matchesAny(p.paths, f.path)) continue;
    const s = tokenize(f.content);
    const seen = new Set<number>();
    s.tokens.forEach((t, i) => {
      if (t.kind !== "id" || !isLogger(t.v)) return;
      if (!isDot(at(s, i + 1)) || !isId(s, i + 2)) return;
      const open = at(s, i + 3) === "?." ? i + 4 : i + 3;
      const close = s.match.get(open);
      if (at(s, open) !== "(" || close === undefined) return;
      const hit = loggedNames(s, open + 1, close, isSafe).find(
        (r) => rule.secret(r.name) && !rule.allowed(r.name),
      );
      if (!hit) return;
      const { line, snippet } = locate(
        f.content,
        s.tokens[hit.token]?.start ?? t.start,
      );
      if (seen.has(line)) return;
      seen.add(line);
      out.push({ patternId: p.id, file: f.path, line, snippet });
    });
  }
  return sortViolations(out);
}

// ─── route-auth ──────────────────────────────────────────────────────────────

const METHODS = new Set(["get", "post", "put", "patch", "delete", "all"]);
const ROUTE_NAME = /^(?:app|router|server|routes)$|(?:App|Router|Routes)$/;
const ROUTER_FACTORY = /Hono|Router|Elysia|^express$/;

/**
 * Auth middleware identifiers. Names that announce the absence of auth
 * (`noAuth`, `optional`, `public`…) and "author" words never count.
 */
const DEFAULT_GUARD =
  "\\b(?!\\w*(?:[Nn]o[Aa]uth|[Oo]ptional|[Ss]kip|[Pp]ublic|[Aa]nonymous|[Aa]uthor(?!i[sz])))" +
  "(?:require(?:Auth|Session|User|Login|ApiKey|Token|Admin|Role|Bearer|Viewer)\\w*" +
  "|\\w*(?:[Aa]uth|[Ss]ession|[Aa]pi[Kk]ey|[Bb]earer|[Tt]oken|[Jj]wt)\\w*(?:Middleware|Guard)" +
  "|\\w*(?<!O)Auth|auth|authenticate\\w*|ensureAuth\\w*|isAuthenticated|jwt" +
  "|verify(?:Token|Jwt|Session|ApiKey|Signature)\\w*)\\b";

interface Receiver {
  /** Identity: name plus visible declaration, so same-named apps do not mix. */
  key: string;
  /** Known to be a router by name or construction. */
  router: boolean;
  chained: boolean;
}

const escapeRe = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether a middleware argument's code (space-joined tokens) names a guard. */
type Guard = (code: string) => boolean;

/**
 * The `guard` regex, or any of `guard_names` as whole identifiers. A dotted
 * name (`policy.required`) matches that member chain.
 */
function guardRule(p: DetectorPattern): Guard {
  const re = compileRegex(p, "guard", p.detector.guard ?? DEFAULT_GUARD);
  const names = optionalList(p, "guard_names").map((name) => {
    const chain = name.split(".").map(escapeRe).join(" \\??\\. ");
    return new RegExp(`(?<![\\w$#])${chain}(?![\\w$])`);
  });
  return (code) => re.test(code) || names.some((n) => n.test(code));
}

// A binding is visible from its token to the end of its scope. An unclear end
// is taken as wide: a scope cut short would let an outer `use()` cover another
// router.

const DECLARERS = new Set(["const", "let", "var"]);
/** What can sit before and after a parameter or a destructured name. */
const BINDING_PREV = new Set(["(", ",", "{", "[", ":", "..."]);
const BINDING_NEXT = new Set([")", ",", "}", "]", "="]);
/** Parentheses after these hold a condition, not parameters. */
const CONDITIONS = new Set(["if", "while", "switch"]);
/** What can sit before a `name: Type` parameter. */
const TYPED_PREV = new Set(
  "( , ... private public protected readonly".split(" "),
);
/** A `{` after one of these, in a return type, is part of the type. */
const TYPE_PREV = new Set(": | & < , ? extends is keyof readonly".split(" "));

/** True when the token at `i` begins a new statement without a `;`. */
function startsStatement(s: Source, i: number): boolean {
  const a = s.tokens[i - 1];
  const b = s.tokens[i];
  if (!a || b?.kind !== "id" || !s.code.slice(a.end, b.start).includes("\n"))
    return false;
  if (/^(?:as|satisfies|instanceof|in|of)$/.test(b.v)) return false;
  return a.kind === "punct" ? ")]}»".includes(a.v) : !KEYWORDS.has(a.v);
}

/** Index of the last token of the expression starting at `from`. */
function expressionEnd(s: Source, from: number): number {
  let angles = 0;
  let i = from;
  for (; i < s.tokens.length; i++) {
    const v = at(s, i);
    if (v === ";" || (v === "," && angles === 0) || ")]}»".includes(v)) break;
    if (i > from && startsStatement(s, i)) break;
    if (v === "<") angles++;
    else if (v === ">" && angles > 0) angles--;
    else if ("([{«".includes(v)) i = s.match.get(i) ?? i;
  }
  return i - 1;
}

/**
 * Last token of the function body following a parameter list that ends before
 * `from` (a return type may come first), or undefined when there is no body.
 */
function bodyEnd(s: Source, from: number): number | undefined {
  let i = from;
  if (at(s, i) === ":") {
    let angles = 0;
    for (i++; at(s, i) !== "=>"; i++) {
      const v = at(s, i);
      if (v === "{" && !TYPE_PREV.has(at(s, i - 1))) break;
      // `v` is empty past the last token, which every string includes.
      if (")]}".includes(v) || v === ";" || (v === "," && angles === 0))
        return undefined;
      if (v === "<") angles++;
      else if (v === ">") angles--;
      else if ("([{«".includes(v)) i = s.match.get(i) ?? i;
    }
  }
  if (at(s, i) === "=>") {
    if (at(s, i + 1) !== "{") return expressionEnd(s, i + 1);
    i++;
  }
  if (at(s, i) !== "{") return undefined;
  let end = s.match.get(i);
  // `(): () => { a: B } {` puts a type literal first: keep any block after it.
  while (end !== undefined && at(s, end + 1) === "{")
    end = s.match.get(end + 1);
  return end;
}

/** End of the function whose parameter list may open at `open`. */
function parameterScope(s: Source, open: number): number | undefined {
  const close = s.match.get(open);
  if (close === undefined || CONDITIONS.has(at(s, open - 1))) return undefined;
  return bodyEnd(s, close + 1);
}

/** End of the block around token `i`; the file when there is none. */
function blockEnd(s: Source, i: number): number {
  let open = s.parent[i] ?? -1;
  while (open >= 0 && at(s, open) !== "{") open = s.parent[open] ?? -1;
  return s.match.get(open) ?? s.tokens.length;
}

/** Scope end of the `const`, `let` or `var` at `keyword`. */
function variableScope(s: Source, keyword: number): number {
  // `var` outlives its block: leave it visible to the rest of the file.
  if (at(s, keyword) === "var") return s.tokens.length;
  const open = s.parent[keyword] ?? -1;
  if (at(s, open) === "(") {
    // A loop header: the variable belongs to the loop body.
    const close = s.match.get(open) as number;
    if (at(s, close + 1) === "{") return s.match.get(close + 1) as number;
  }
  return blockEnd(s, keyword);
}

/** The `const`, `let` or `var` whose list goes on to token `i`, else -1. */
function listKeyword(s: Source, i: number): number {
  for (let j = i - 1; j >= 0; j--) {
    const v = at(s, j);
    if (DECLARERS.has(v)) return j;
    if (v === ";" || "([{«".includes(v)) break;
    if (")]}»".includes(v)) j = s.match.get(j) ?? j;
  }
  return -1;
}

/** Where the binding declared at token `i` ends; undefined if it declares none. */
function scopeEnd(s: Source, i: number): number | undefined {
  if (at(s, i + 1) === "=>") return bodyEnd(s, i + 1);
  const prev = at(s, i - 1);
  if (DECLARERS.has(prev)) return variableScope(s, i - 1);
  const next = at(s, i + 1);
  let open = s.parent[i] ?? -1;
  const typed = next === ":" || (next === "?" && at(s, i + 2) === ":");
  // `const a = 1, name = ...`
  const keyword =
    prev === "," && (typed || next === "=") ? listKeyword(s, i) : -1;
  if (keyword >= 0) return variableScope(s, keyword);
  // `name:` is a parameter directly inside `(`, a property inside `{`.
  if (typed && TYPED_PREV.has(prev) && at(s, open) === "(")
    return parameterScope(s, open) ?? blockEnd(s, open);
  // An untyped or destructured name: climb out of the pattern.
  if (!BINDING_PREV.has(prev) || !BINDING_NEXT.has(next)) return undefined;
  while (at(s, open) === "{" || at(s, open) === "[") {
    if (DECLARERS.has(at(s, open - 1))) return variableScope(s, open - 1);
    if (!BINDING_PREV.has(at(s, open - 1))) return undefined;
    open = s.parent[open] ?? -1;
  }
  return at(s, open) === "(" ? parameterScope(s, open) : undefined;
}

/**
 * Offset of the nearest declaration of `name` whose scope holds the token at
 * `use`, else -1.
 */
function declarationOffset(s: Source, name: string, use: number): number {
  for (let i = use - 1; i >= 0; i--) {
    if (at(s, i) !== name) continue;
    const end = scopeEnd(s, i);
    if (end !== undefined && use <= end) return s.tokens[i]?.start ?? -1;
  }
  return -1;
}

/** True when `name` is assigned a router instance somewhere in the file. */
const constructedRouter = (s: Source, name: string) =>
  new RegExp(
    `\\b(?:const|let|var)\\s+${escapeRe(name)}(?![\\w$])(?:\\s*:[^=;]*)?\\s*=\\s*` +
      "(?:new\\s+(?:OpenAPIHono|Hono|Elysia|Router)\\b|express(?:\\.Router)?\\s*\\(|(?:create)?Router\\s*\\(|[\\w$.]+\\.basePath\\s*\\()",
  ).test(s.code);

/** What `.method(` at dot token `dot` is called on. */
function receiverOf(s: Source, dot: number): Receiver | undefined {
  // Walk back over `.name(...)` links to the root of the chain.
  let j = dot - 1;
  let chained = false;
  let root = -1;
  while (j >= 0 && root < 0) {
    if (at(s, j) === "!") j--;
    else if (at(s, j) === ")") {
      const open = s.match.get(j);
      if (open === undefined) return undefined;
      let callee = open - 1;
      if (at(s, callee) === ">") {
        for (let depth = 0; callee >= 0; callee--) {
          if (at(s, callee) === ">") depth++;
          else if (at(s, callee) === "<" && --depth === 0) break;
        }
        callee--;
      }
      if (!isId(s, callee)) return undefined;
      chained = true;
      j = callee;
    } else if (isId(s, j)) {
      if (isDot(at(s, j - 1))) j -= 2;
      else root = j;
    } else return undefined;
  }
  if (root < 0) return undefined;

  // The receiver path is the dotted name up to the first call.
  let last = root;
  while (last + 2 < dot && isDot(at(s, last + 1)) && isId(s, last + 2)) {
    if (chained && (at(s, last + 3) === "(" || at(s, last + 3) === "<")) break;
    last += 2;
  }
  const constructed = at(s, root - 1) === "new";
  const factory = chained && (constructed || at(s, last + 1) === "(");
  let name = at(s, last);
  let path = text(s, root, last + 1).replace(/\s|\?/g, "");
  let declared = root;
  let router = ROUTE_NAME.test(name);
  if (factory) {
    router ||= ROUTER_FACTORY.test(name);
    const before = root - (constructed ? 2 : 1);
    if (at(s, before) === "=" && isId(s, before - 1)) {
      name = path = at(s, before - 1);
      declared = root;
    } else {
      return {
        key: `chain@${s.tokens[root]?.start}`,
        router,
        chained,
      };
    }
  }
  router ||= constructedRouter(s, name);
  const offset = declarationOffset(s, path.split(".")[0] as string, declared);
  return { key: `${path}@${offset}`, router, chained };
}

/** `const NAME = "value"` in the same file. */
function constantValue(s: Source, name: string): string | undefined {
  for (let i = 0; i < s.tokens.length; i++) {
    if (at(s, i) !== name || at(s, i - 1) !== "const") continue;
    if (at(s, i + 1) === "=") return literalText(s, i + 2);
  }
  return undefined;
}

/** The path named by an argument: literal, constant, or the identifier itself. */
function pathArg(
  s: Source,
  [from, to]: [number, number],
): { path: string; literal: boolean } | undefined {
  const value = literalText(s, from);
  const after = at(s, from) === "«" ? (s.match.get(from) ?? from) : from;
  if (value !== undefined && after + 1 === to)
    return { path: value, literal: true };
  for (let i = from; i < to; i++)
    if (!(isId(s, i) || isDot(at(s, i)))) return undefined;
  const name = text(s, from, to);
  const resolved = constantValue(s, name);
  return resolved === undefined
    ? { path: name, literal: false }
    : { path: resolved, literal: true };
}

const looksLikePath = (p: string) => /^(?:\/|\*$|\$\{)/.test(p);

/** True when the argument is itself an arrow function or function expression. */
function isFunctionLiteral(s: Source, [from]: [number, number]): boolean {
  let i = from;
  if (at(s, i) === "async") i++;
  if (at(s, i) === "function") return true;
  if (isId(s, i)) return at(s, i + 1) === "=>";
  if (at(s, i) !== "(") return false;
  const close = s.match.get(i);
  if (close === undefined) return false;
  if (at(s, close + 1) === "=>") return true;
  if (at(s, close + 1) !== ":") return false;
  for (let j = close + 2; j < s.tokens.length; j++) {
    if (at(s, j) === "=>") return true;
    if (at(s, j) === "," || at(s, j) === ";" || at(s, j) === ")") return false;
  }
  return false;
}

/** The code of tokens `from`..`to` with nested function bodies removed. */
function withoutBodies(s: Source, from: number, to: number): string {
  let out = "";
  for (let i = from; i < to; i++) {
    out += `${at(s, i)} `;
    if (at(s, i) === "=>" && at(s, i + 1) !== "{") {
      // Expression body: runs to the next comma or unmatched closer.
      for (i++; i < to; i++) {
        const v = at(s, i);
        if ("([{«".includes(v) && s.match.has(i)) i = s.match.get(i) as number;
        else if (v === "," || ")]}»".includes(v)) break;
      }
      i--;
    } else if (at(s, i) === "=>") {
      i = s.match.get(i + 1) ?? i;
    } else if (at(s, i) === "function") {
      let j = i + 1;
      while (j < to && at(s, j) !== "{") j++;
      i = s.match.get(j) ?? j;
    }
  }
  return out;
}

const hasGuard = (s: Source, args: [number, number][], guard: Guard) =>
  args.some((a) => !isFunctionLiteral(s, a) && guard(withoutBodies(s, ...a)));

interface Route {
  method: string;
  path: string;
  guarded: boolean;
}

/** Top-level `key: value` token ranges of the object literal opened at `open`. */
function properties(s: Source, open: number) {
  const out = new Map<string, [number, number]>();
  for (const [from, to] of splitArgs(s, open))
    if (at(s, from + 1) === ":") out.set(at(s, from), [from + 2, to]);
  return out;
}

/** Method, path and middleware of a `createRoute({...})` in the same file. */
function createdRoute(
  s: Source,
  [from, to]: [number, number],
  guard: Guard,
): Route {
  let call = at(s, from) === "createRoute" ? from : -1;
  if (call < 0) {
    const name = text(s, from, to);
    for (let i = 0; i < s.tokens.length; i++)
      if (
        at(s, i) === name &&
        at(s, i - 1) === "const" &&
        at(s, i + 1) === "=" &&
        at(s, i + 2) === "createRoute"
      )
        call = i + 2;
  }
  const unresolved = {
    method: "ALL",
    path: text(s, from, to),
    guarded: false,
  };
  if (call < 0 || at(s, call + 1) !== "(" || at(s, call + 2) !== "{")
    return unresolved;
  const props = properties(s, call + 2);
  const method = props.get("method");
  const path = props.get("path");
  const middleware = props.get("middleware");
  if (!method || !path) return unresolved;
  return {
    method: (literalText(s, method[0]) ?? "all").toUpperCase(),
    path: pathArg(s, path)?.path ?? unresolved.path,
    guarded: middleware !== undefined && hasGuard(s, [middleware], guard),
  };
}

/** Path segments with every parameter spelling reduced to `:`. */
const segments = (path: string) =>
  path
    .split("/")
    .filter((x) => x !== "")
    .map((x) => (/^(?::|\{.*\}$|\$\{.*\}$)/.test(x) ? ":" : x));

/**
 * Segment match with a trailing `*` prefix form. With `paramMatchesAny` (a
 * `use()` path) a parameter covers any segment; in the allowlist a parameter
 * only matches a parameter.
 */
function pathMatches(
  pattern: string,
  path: string,
  paramMatchesAny: boolean,
): boolean {
  if (pattern === "*" || pattern === path) return true;
  // A path held in a variable is unreadable: only its own spelling matches.
  if (!path.startsWith("/")) return false;
  const want = segments(pattern);
  const have = segments(path);
  const prefix = want.at(-1) === "*";
  if (prefix) want.pop();
  if (prefix ? have.length < want.length : have.length !== want.length)
    return false;
  return want.every(
    (w, i) => w === have[i] || (paramMatchesAny && (w === ":" || w === "*")),
  );
}

function isPublic(entries: string[], route: Route): boolean {
  return entries.some((entry) => {
    const [, method, path] = /^(?:([A-Z]+)\s+)?(.*)$/.exec(entry.trim()) ?? [];
    if (method && method !== route.method) return false;
    return pathMatches(path ?? "", route.path, false);
  });
}

interface Cover {
  key: string;
  position: number;
  /** Undefined covers every path on the receiver. */
  path?: string;
}

/** The `use()` call at `open` as a cover, when it installs a guard. */
function guardingUse(
  s: Source,
  key: string,
  open: number,
  guard: Guard,
): Cover | undefined {
  const args = splitArgs(s, open);
  const first = args[0];
  if (!first) return undefined;
  const named = pathArg(s, first);
  let path: string | undefined;
  let rest = args;
  if (named?.literal && looksLikePath(named.path)) {
    path = named.path;
    rest = args.slice(1);
  } else if (named && !named.literal && args.length > 1) {
    // An unreadable path variable: cover nothing rather than everything.
    if (!hasGuard(s, [first], guard)) return undefined;
  }
  if (!hasGuard(s, rest, guard)) return undefined;
  return { key, position: s.tokens[open]?.start ?? 0, path };
}

export function detectRouteAuth(
  p: DetectorPattern,
  files: SourceFile[],
): Violation[] {
  const guard = guardRule(p);
  const publicRoutes = optionalList(p, "public");
  const mounted = optionalList(p, "mounted_behind_auth");
  const out: Violation[] = [];
  for (const f of files) {
    if (!matchesAny(p.paths, f.path) || matchesAny(mounted, f.path)) continue;
    const s = tokenize(f.content);
    const covers: Cover[] = [];
    for (let dot = 0; dot < s.tokens.length; dot++) {
      if (!isDot(at(s, dot)) || at(s, dot + 2) !== "(") continue;
      const verb = at(s, dot + 1);
      if (!(METHODS.has(verb) || verb === "use" || verb === "openapi"))
        continue;
      const receiver = receiverOf(s, dot);
      if (!receiver) continue;
      const open = dot + 2;
      if (verb === "use") {
        const cover = guardingUse(s, receiver.key, open, guard);
        if (cover) covers.push(cover);
        continue;
      }
      const args = splitArgs(s, open);
      const first = args[0];
      if (!first || args.length < 2) continue;
      const rest = args.slice(1);
      let route: Route;
      if (verb === "openapi") {
        if (!receiver.router) continue;
        route = createdRoute(s, first, guard);
        route.guarded ||= hasGuard(s, rest, guard);
      } else {
        const named = pathArg(s, first);
        if (!named || (named.literal && !looksLikePath(named.path))) continue;
        // An unknown chain root counts only with a literal path and a handler.
        const handled =
          receiver.chained &&
          named.literal &&
          rest.some((a) => isFunctionLiteral(s, a));
        if (!receiver.router && !handled) continue;
        route = {
          method: verb.toUpperCase(),
          path: named.path,
          guarded: hasGuard(s, rest, guard),
        };
      }
      const position = s.tokens[dot + 1]?.start ?? 0;
      if (route.guarded || isPublic(publicRoutes, route)) continue;
      if (
        covers.some(
          (c) =>
            c.key === receiver.key &&
            c.position < position &&
            (c.path === undefined || pathMatches(c.path, route.path, true)),
        )
      )
        continue;
      const located = locate(f.content, position);
      out.push({
        patternId: p.id,
        file: f.path,
        line: located.line,
        snippet: located.snippet.includes(text(s, ...first))
          ? located.snippet
          : `${route.method} ${route.path}`,
      });
    }
  }
  return sortViolations(out);
}

export function runSecurityDetector(
  p: DetectorPattern,
  files: SourceFile[],
): Violation[] {
  switch (p.detector.type) {
    case "route-auth":
      return detectRouteAuth(p, files);
    case "secret-comparison":
      return detectSecretComparison(p, files);
    case "secret-logging":
      return detectSecretLogging(p, files);
    default:
      throw new Error(`${p.id}: unknown detector type ${p.detector.type}`);
  }
}
