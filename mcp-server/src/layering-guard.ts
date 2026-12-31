/**
 * mcp-server/src/layering-guard.ts
 *
 * Pure, source-text scanner behind `layering-guard.unit.test.ts`. It encodes
 * the MCP half of the "Layering rule" in docs/architecture.md: tools are thin
 * adapters that "do not filter results after the fact". A value a caller needs
 * to filter by is sent upstream as a query parameter so `total` and
 * `nextCursor` stay exact.
 *
 * Structural check: find each `.filter/.find/.findLast/.findIndex/.some/.every`
 * callback (first parameter), `.reduce/.reduceRight` callback (second
 * parameter, the row) and `for (const p of rows)` loop, take the row
 * variable `p`, and flag it when the callback body compares a row member of
 * `p` (`p.a`, `p.a.b`, `p.a.toLowerCase()`, `String(p.a)`) with `===`, `!==`,
 * `==`, `!=`, or tests membership with `.has(...)` / `.includes(...)`. Type
 * guards, truthiness, `isRow`, `typeof p.a` shape checks, comparisons of the parameter itself (not a
 * member) and callbacks that never touch a member comparison are not flagged.
 * Legit local filtering (the upstream cannot express it) goes on
 * POST_FILTER_ALLOWLIST with a reason.
 *
 * The tree walk (toolSourceFiles / scanToolTree) covers every subfolder of
 * tools/, so the chat tool files in tools/chat/ are held to the same rule;
 * chat client calls (`chat.x(...)`) count as upstream calls for the
 * repeated-upstream check.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ToolViolation {
  line: number;
  /** Whitespace-normalised text of the whole call or loop. */
  snippet: string;
}

export interface PostFilterAllowance {
  file: string;
  /** Substring of the normalised snippet identifying the permitted filter. */
  snippet: string;
  reason: string;
}

export const POST_FILTER_ALLOWLIST: readonly PostFilterAllowance[] = [
  {
    file: "sessions.ts",
    snippet: "s.slug === slug",
    reason:
      "Slug disambiguation: GET /sessions?q= is a fuzzy search, so the exact-slug match to list the accounts a slug exists in has no upstream equivalent. It builds an error message, not a result page.",
  },
  {
    file: "review-findings-tool.ts",
    snippet: "g.key.severity !== NOT_RECORDED",
    reason:
      "Post-processes an aggregate summary response (groups of a groupBy query) to find the recorded date range; it drops a synthetic sentinel group the API returns, not a filterable row field.",
  },
  {
    file: "metric-get.ts",
    snippet: "levenshtein(e.id, lower)",
    reason:
      "Did-you-mean suggestions over the static in-process metric catalog, not upstream rows.",
  },
  {
    file: "common-inputs.ts",
    snippet: "a.name.toLowerCase() === lower",
    reason:
      "Account name to id resolution over the full accounts list; GET /accounts has no name filter and the match is case-insensitive with ambiguity detection.",
  },
  {
    file: "sessions.ts",
    snippet: "r?.ownerLookup",
    reason:
      "Reads a response-level status flag from the upstream envelopes (page and counts) to add an explanatory note; no row is dropped or selected.",
  },
  {
    file: "review-findings-tool.ts",
    snippet: "x.type === t",
    reason:
      "Picks a date part out of Intl.DateTimeFormat parts for timezone maths; not upstream rows.",
  },
  {
    file: "review-findings-tool.ts",
    snippet: "g.key.severity === NOT_RECORDED",
    reason:
      "Same aggregate summary as the filter above: finds whether the synthetic not-recorded group carries a date bucket inside the range; groups of a groupBy response, not a filterable row field.",
  },
  {
    file: "pr-get.ts",
    snippet: "for (const o of asRows(pass.outcomes))",
    reason:
      "Aggregates every outcome of the already-fetched review passes into a per-reviewer rollup (Map keyed by type); nothing is excluded, so total and paging stay exact.",
  },
  {
    file: "common-inputs.ts",
    snippet: "a.id === value",
    reason:
      "Account id-or-name resolution over the full accounts list (see the name match below); GET /accounts has no id-or-name filter.",
  },
  {
    file: "blocked-overview.ts",
    snippet: "for (const i of items)",
    reason:
      "Partitions the one item list into the tasks and prs output keys; every item lands in exactly one, none is dropped.",
  },
  {
    file: "metric-get.ts",
    snippet: "e.id === args.metric",
    reason:
      "Looks the requested metric up in the static in-process catalog, not upstream rows.",
  },
];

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

/** Index just past the `)` matching the `(` at `open`, or -1. */
function matchParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")" && --depth === 0) return i + 1;
  }
  return -1;
}

const OPS = "(?:===|!==|==|!=)";

function comparesRowMember(param: string, body: string): boolean {
  // p.a / p.a.b / p.a.toLowerCase() / p?.a, optionally wrapped in one call
  const member = String.raw`(?<!typeof\s)(?:\w+\()?\b${param}\s*\??\.\s*\w+(?:\s*\??\.\s*\w+(?:\([^()]*\))?)*\)?`;
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- param is a callback or loop variable name read from this repo's own source by the layering test; identifier characters carry no quantifier or group
  const eq = new RegExp(`${member}\\s*${OPS}|${OPS}\\s*${member}`);
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- same captured identifier as the pattern above, inside a fixed template
  const membership = new RegExp(
    String.raw`\.(?:has|includes)\(\s*${member}\s*\)`,
  );
  return eq.test(body) || membership.test(body);
}

/** Array methods whose callback receives upstream rows; value = row param index. */
const ROW_METHODS: Readonly<Record<string, number>> = {
  filter: 0,
  find: 0,
  findLast: 0,
  findIndex: 0,
  findLastIndex: 0,
  some: 0,
  every: 0,
  reduce: 1,
  reduceRight: 1,
};

/** Index of the `)`/`}` matching the opener at `open`, or -1. */
function matchClose(src: string, open: number): number {
  const o = src[open] as string;
  const c = o === "(" ? ")" : "}";
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === o) depth++;
    else if (src[i] === c && --depth === 0) return i;
  }
  return -1;
}

/** Name of the callback parameter at `index` for an inline arrow/function callback. */
function callbackParam(args: string, index: number): string | null {
  const arrow = args.indexOf("=>");
  const fn = args.match(/^\s*(?:async\s+)?function\s*\w*\s*\(/);
  let list: string;
  if (fn) {
    const open = fn[0].length - 1;
    const close = matchClose(args, open);
    if (close < 0) return null;
    list = args.slice(open + 1, close);
  } else if (arrow >= 0) {
    list = args.slice(0, arrow).replace(/^\s*(?:async\s+)?/, "");
    if (list.trim().startsWith("(")) {
      const t = list.trim();
      list = t.slice(1, t.lastIndexOf(")"));
    }
  } else {
    return null; // a named callback (isRow, Boolean): nothing to inspect
  }
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of list) {
    if ("([{<".includes(ch)) depth++;
    else if (")]}>".includes(ch) && ch !== ">") depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  parts.push(cur);
  const m = (parts[index] ?? "").match(/^\s*([A-Za-z_$][\w$]*)\s*(?:[:=?]|$)/);
  return m ? (m[1] as string) : null;
}

function callbackBody(args: string): string {
  const arrow = args.indexOf("=>");
  if (arrow >= 0) return args.slice(arrow + 2);
  return args.slice(args.indexOf("{"));
}

export function scanToolSource(source: string): ToolViolation[] {
  const src = mask(source);
  const out: ToolViolation[] = [];
  const push = (index: number, end: number) =>
    out.push({
      line: lineOf(src, index),
      snippet: src.slice(index, end).replace(/\s+/g, " "),
    });

  // `.filter(` / `.find(` / `.some(` / `.reduce(` ... with an inline callback
  const re = new RegExp(
    `\\.(${Object.keys(ROW_METHODS).join("|")})\\s*\\(`,
    "g",
  );
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const open = m.index + m[0].length - 1;
    const end = matchParen(src, open);
    if (end < 0) continue;
    const args = src.slice(open + 1, end - 1);
    const p = callbackParam(args, ROW_METHODS[m[1] as string] as number);
    if (!p) continue;
    if (!comparesRowMember(p, callbackBody(args))) continue;
    push(m.index, end);
  }

  // `for (const r of rows) { if (r.a === x) ... }`
  const loop =
    /\bfor\s*(?:await\s*)?\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\b/g;
  for (let m = loop.exec(src); m; m = loop.exec(src)) {
    const open = src.indexOf("(", m.index);
    const headEnd = matchParen(src, open);
    if (headEnd < 0) continue;
    let bodyStart = headEnd;
    while (/\s/.test(src[bodyStart] ?? "")) bodyStart++;
    let end: number;
    if (src[bodyStart] === "{") {
      const close = matchClose(src, bodyStart);
      if (close < 0) continue;
      end = close + 1;
    } else {
      const semi = src.indexOf(";", bodyStart);
      end = semi < 0 ? src.length : semi + 1;
    }
    if (!comparesRowMember(m[1] as string, src.slice(headEnd, end))) continue;
    push(m.index, end);
  }
  return out.sort((a, b) => a.line - b.line);
}

// ---------------------------------------------------------------------------
// Repeated upstream calls
//
// A tool makes a fixed number of upstream reads. Following pages itself (a
// loop that re-reads with `nextCursor`) or looking up each row in turn (an
// upstream read per item, in a loop or a `.map` callback) reimplements what
// the API does in one request, and turns one tool call into an unbounded
// number of upstream requests. A page is one read and `nextCursor` goes back
// to the caller; a per-item need becomes a query parameter, `fields=` or
// `expand=` on the one list read.
//
// Structural check: an "upstream call" is `<x>.taskStore.get(`,
// `<x>.metrics.get(` (any verb) or `reader.get(`. A call is repeated when it
// sits inside a loop region (`for`, `while`, `do`, or the inline callback of
// `.map/.forEach/.flatMap/...`), directly or through a file-local helper that
// makes an upstream call (followed to a fixed point, so a helper that calls a
// helper counts).
// ---------------------------------------------------------------------------

export type RepeatedUpstreamKind =
  | "upstream-in-loop"
  | "upstream-helper-in-loop";

export interface RepeatedUpstreamViolation {
  kind: RepeatedUpstreamKind;
  line: number;
  /** Whitespace-normalised text of the offending call. */
  snippet: string;
}

export interface RepeatedUpstreamAllowance {
  file: string;
  /** Substring of the normalised snippet identifying the permitted call. */
  snippet: string;
  reason: string;
}

/** Reviewed repeated upstream calls. Per occurrence; a stale entry fails the guard. */
export const REPEATED_UPSTREAM_ALLOWLIST: readonly RepeatedUpstreamAllowance[] =
  [
    {
      file: "sessions.ts",
      snippet: "{ ...base, state, limit: 1,",
      reason:
        "One count read per fixed session state (the COUNTED_STATES constant, so a fixed number of requests, never per returned row): GET /sessions has no per-state totals and `total` of a limit=1 read is the exact count.",
    },
  ];

const UPSTREAM_CALL =
  /\b(?:taskStore|metrics|chat)\s*\.\s*\w+\s*\(|\breader\s*\.\s*get\s*\(/g;

/** Array methods whose callback runs once per element. */
const ITERATING_METHODS = [
  "map",
  "forEach",
  "flatMap",
  "filter",
  "find",
  "findLast",
  "findIndex",
  "some",
  "every",
  "reduce",
  "reduceRight",
];

interface Span {
  start: number;
  end: number;
}

/** Spans of loop bodies and per-element callbacks (masked source). */
function loopRegions(src: string): Span[] {
  const spans: Span[] = [];
  const stmtEnd = (from: number): number => {
    let i = from;
    while (/\s/.test(src[i] ?? "")) i++;
    if (src[i] === "{") {
      const close = matchClose(src, i);
      return close < 0 ? src.length : close + 1;
    }
    const semi = src.indexOf(";", i);
    return semi < 0 ? src.length : semi + 1;
  };

  const loopRe = /\b(for|while)\s*(?:await\s*)?\(/g;
  for (let m = loopRe.exec(src); m; m = loopRe.exec(src)) {
    const open = m.index + m[0].length - 1;
    const headEnd = matchParen(src, open);
    if (headEnd < 0) continue;
    // `do { ... } while (cond)`: the `while` is the tail, not a loop of its own.
    if (m[1] === "while" && /\}\s*$/.test(src.slice(0, m.index))) {
      const before = src.slice(0, m.index).trimEnd();
      const openBrace = lastOpenBrace(before);
      if (openBrace >= 0 && /\bdo\s*$/.test(before.slice(0, openBrace))) {
        continue;
      }
    }
    // The head counts too: `for (let p = await get(); ...; p = await get())`.
    spans.push({ start: open, end: stmtEnd(headEnd) });
  }

  const doRe = /\bdo\s*\{/g;
  for (let m = doRe.exec(src); m; m = doRe.exec(src)) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(src, open);
    if (close < 0) continue;
    const tail = src.slice(close + 1).match(/^\s*while\s*\(/);
    const tailEnd = tail
      ? matchParen(src, close + 1 + tail[0].length - 1)
      : close + 1;
    spans.push({ start: open, end: tailEnd < 0 ? close + 1 : tailEnd });
  }

  const iterRe = new RegExp(
    `\\.(?:${ITERATING_METHODS.join("|")})\\s*\\(`,
    "g",
  );
  for (let m = iterRe.exec(src); m; m = iterRe.exec(src)) {
    const open = m.index + m[0].length - 1;
    const end = matchParen(src, open);
    if (end < 0) continue;
    spans.push({ start: open, end });
  }
  return spans;
}

/** Index of the `{` whose `}` is the last character of `text`, or -1. */
function lastOpenBrace(text: string): number {
  let depth = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] === "}") depth++;
    else if (text[i] === "{" && --depth === 0) return i;
  }
  return -1;
}

/** Name -> body span of each file-local function (declaration or arrow const). */
function localFunctions(src: string): Map<string, Span> {
  const fns = new Map<string, Span>();
  const bodyAfterParams = (from: number): Span | null => {
    // `from` is just past the parameter list's `)`. Skip a return type, whose
    // own braces sit inside `<...>` (Promise<{ a: string }>).
    let angle = 0;
    for (let i = from; i < src.length; i++) {
      const ch = src[i];
      if (ch === "<") angle++;
      else if (ch === ">" && src[i - 1] !== "=") angle--;
      else if (ch === "{" && angle <= 0) {
        const close = matchClose(src, i);
        return close < 0 ? null : { start: i, end: close + 1 };
      } else if (ch === ";" && angle <= 0) return null;
    }
    return null;
  };

  const declRe = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^()]*>)?\s*\(/g;
  for (let m = declRe.exec(src); m; m = declRe.exec(src)) {
    const open = m.index + m[0].length - 1;
    const end = matchParen(src, open);
    const body = end < 0 ? null : bodyAfterParams(end);
    if (body) fns.set(m[1] as string, body);
  }

  const arrowRe =
    /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*(?::[^={]+)?=>/g;
  for (let m = arrowRe.exec(src); m; m = arrowRe.exec(src)) {
    let i = m.index + m[0].length;
    while (/\s/.test(src[i] ?? "")) i++;
    if (src[i] === "{") {
      const close = matchClose(src, i);
      if (close >= 0) fns.set(m[1] as string, { start: i, end: close + 1 });
    } else {
      const semi = src.indexOf(";", i);
      fns.set(m[1] as string, {
        start: i,
        end: semi < 0 ? src.length : semi + 1,
      });
    }
  }
  return fns;
}

const inside = (spans: readonly Span[], index: number): boolean =>
  spans.some((s) => index >= s.start && index < s.end);

export function scanRepeatedUpstreamSource(
  source: string,
): RepeatedUpstreamViolation[] {
  const src = mask(source);
  const regions = loopRegions(src);
  const out: RepeatedUpstreamViolation[] = [];
  const seen = new Set<number>();
  const push = (
    kind: RepeatedUpstreamKind,
    index: number,
    end: number,
  ): void => {
    if (seen.has(index)) return;
    seen.add(index);
    out.push({
      kind,
      line: lineOf(src, index),
      snippet: src.slice(index, end).replace(/\s+/g, " "),
    });
  };
  const callEnd = (open: number): number => {
    const end = matchParen(src, open);
    return end < 0 ? src.length : end;
  };

  const upstream: number[] = [];
  for (let m = UPSTREAM_CALL.exec(src); m; m = UPSTREAM_CALL.exec(src)) {
    upstream.push(m.index);
    if (inside(regions, m.index)) {
      push("upstream-in-loop", m.index, callEnd(m.index + m[0].length - 1));
    }
  }

  // Helpers (file-local functions) that reach upstream, to a fixed point.
  const fns = localFunctions(src);
  const reaching = new Set<string>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const [name, body] of fns) {
      if (reaching.has(name)) continue;
      const hitsUpstream = upstream.some(
        (i) => i >= body.start && i < body.end,
      );
      const hitsHelper = [...reaching].some((h) =>
        // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- h is a function name captured with an identifier-only regex from this repo's own source, so it carries no quantifier or group
        new RegExp(`\\b${h}\\s*\\(`).test(src.slice(body.start, body.end)),
      );
      if (hitsUpstream || hitsHelper) {
        reaching.add(name);
        changed = true;
      }
    }
  }
  for (const name of reaching) {
    const re = new RegExp(
      `(?<![.\\w$])${name.replace(/\$/g, "\\$")}\\s*\\(`,
      "g",
    );
    for (let m = re.exec(src); m; m = re.exec(src)) {
      const body = fns.get(name) as Span;
      // The definition itself (and a recursive call inside it) is not a use.
      if (m.index >= body.start && m.index < body.end) continue;
      if (/\bfunction\s*\*?\s*$/.test(src.slice(0, m.index))) continue;
      if (inside(regions, m.index)) {
        push(
          "upstream-helper-in-loop",
          m.index,
          callEnd(m.index + m[0].length - 1),
        );
      }
    }
  }
  return out.sort((a, b) => a.line - b.line);
}

/**
 * Tool source files under `toolsDir`, including every subfolder (so
 * tools/chat/ is covered), as `/`-separated paths relative to it. Test files
 * are skipped.
 */
export function toolSourceFiles(toolsDir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(toolsDir, prefix), {
    withFileTypes: true,
  })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...toolSourceFiles(toolsDir, rel));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts"))
      out.push(rel);
  }
  return out.sort();
}

/** Post-filter violations in every tool file under `toolsDir` not excused by the allowlist. */
export function scanToolTree(
  toolsDir: string,
  allowlist: readonly PostFilterAllowance[],
): (ToolViolation & { file: string })[] {
  return toolSourceFiles(toolsDir).flatMap((file) =>
    scanToolSource(readFileSync(join(toolsDir, file), "utf8"))
      .filter(
        (v) =>
          !allowlist.some(
            (a) => a.file === file && v.snippet.includes(a.snippet),
          ),
      )
      .map((v) => ({ file, ...v })),
  );
}
