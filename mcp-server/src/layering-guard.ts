/**
 * mcp-server/src/layering-guard.ts
 *
 * Pure, source-text scanner behind `layering-guard.unit.test.ts`. It encodes
 * the MCP half of the "Layering rule" in docs/architecture.md: tools are thin
 * adapters that "do not filter results after the fact". A value a caller needs
 * to filter by is sent upstream as a query parameter so `total` and
 * `nextCursor` stay exact.
 *
 * Structural check: find each `.filter(<callback>)`, take the callback's first
 * parameter `p`, and flag it when the callback body compares a row member of
 * `p` (`p.a`, `p.a.b`, `p.a.toLowerCase()`, `String(p.a)`) with `===`, `!==`,
 * `==`, `!=`, or tests membership with `.has(...)` / `.includes(...)`. Type
 * guards, truthiness, `isRow`, `typeof p.a` shape checks, comparisons of the parameter itself (not a
 * member) and callbacks that never touch a member comparison are not flagged.
 * Legit local filtering (the upstream cannot express it) goes on
 * POST_FILTER_ALLOWLIST with a reason.
 */

export interface ToolViolation {
  line: number;
  /** Whitespace-normalised text of the whole `.filter(...)` call. */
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
    file: "sessions.ts",
    snippet: "FINISHED.has(String(t.status))",
    reason:
      "Presentation of an already-fetched, bounded session task list (unfinishedTasks next to taskCounts), not a paged result; total and nextCursor are not reported for it.",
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

const OPS = String.raw`(?:===|!==|==|!=)`;

function comparesRowMember(param: string, body: string): boolean {
  // p.a / p.a.b / p.a.toLowerCase() / p?.a, optionally wrapped in one call
  const member = String.raw`(?<!typeof\s)(?:\w+\()?\b${param}\s*\??\.\s*\w+(?:\s*\??\.\s*\w+(?:\([^()]*\))?)*\)?`;
  const eq = new RegExp(`${member}\\s*${OPS}|${OPS}\\s*${member}`);
  const membership = new RegExp(
    String.raw`\.(?:has|includes)\(\s*${member}\s*\)`,
  );
  return eq.test(body) || membership.test(body);
}

export function scanToolSource(source: string): ToolViolation[] {
  const src = mask(source);
  const out: ToolViolation[] = [];
  const re = /\.filter\s*\(/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const open = m.index + m[0].length - 1;
    const end = matchParen(src, open);
    if (end < 0) continue;
    const args = src.slice(open + 1, end - 1);
    const p = args.match(/^\s*\(?\s*([A-Za-z_$][\w$]*)\s*[,:)=]/);
    if (!p || !/=>/.test(args)) continue; // not an inline arrow callback
    const body = args.slice(args.indexOf("=>") + 2);
    if (!comparesRowMember(p[1] as string, body)) continue;
    out.push({
      line: lineOf(src, m.index),
      snippet: src.slice(m.index, end).replace(/\s+/g, " "),
    });
  }
  return out;
}
