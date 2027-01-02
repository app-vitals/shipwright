/**
 * Every block instruction in the plugin sends `reasonCode` (block-reasons 5.3).
 *
 * An instruction is a piece of plugin markdown (a fenced block, a list item, a
 * table row or a paragraph) that writes a block or names the reason one is written
 * with. Each must name one code per write, and the code for a fixed reason text is
 * the one the store would have parsed from that text. Codes come from the table in
 * `reason-code.ts`; none is listed here.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { deriveReasonCode, resolverFor, UNCLASSIFIED } from "./reason-code";

const SRC = join(import.meta.dir, "../../plugin-src/shipwright");

/** Generated tables describe the codes; they instruct no write. */
const GENERATED =
  /<!-- reason-codes:start[^>]*-->[\s\S]*?<!-- reason-codes:end -->/g;

/**
 * Text that reads or describes a block and writes none. Each entry must still
 * match a detected segment, so a stale one fails.
 */
const DESCRIPTIVE: readonly (readonly [file: string, snippet: string])[] = [
  ["agents/code-reviewer.md", "**Single blocking mechanism.**"],
  ["agents/docs-refresher.md", "emit the `AUTO_DOCS_METRICS` block"],
  ["skills/merge/SKILL.md", "**Do not PATCH the task to"],
  ["skills/system-cron-triage/SKILL.md", "`status: blocked`: `POST"],
  ["skills/unblock/SKILL.md", "Discover every `status: 'blocked'` task"],
  ["skills/unblock/SKILL.md", "If its `status` is `blocked`"],
  ["skills/unblock/SKILL.md", "`POST /tasks/:id/unblock`. With no body"],
];

// ─── Segments ────────────────────────────────────────────────────────────────

interface Segment {
  text: string;
  fenced: boolean;
}

function segments(source: string): Segment[] {
  const out: Segment[] = [];
  let buffer: string[] = [];
  let fence: string | null = null;
  /** Column names of a table whose rows each give a block reason. */
  let reasonColumns: string[] | null = null;
  const flush = (fenced = false): void => {
    if (buffer.length > 0) out.push({ text: buffer.join("\n"), fenced });
    buffer = [];
  };
  const row = (line: string): void => {
    const cells = line.split("|").map((c) => c.trim());
    if (cells.includes("`{blockedReason}`")) reasonColumns = cells;
    else if (reasonColumns !== null && !/^[|\s:-]+$/.test(line)) {
      // Label each cell with its column, so a row reads as one instruction.
      const labelled = cells.map((c, i) => `${reasonColumns?.[i]}: ${c}`);
      out.push({ text: labelled.join(" "), fenced: false });
      return;
    }
    out.push({ text: line, fenced: false });
  };
  for (const line of source.replace(GENERATED, "").split("\n")) {
    const mark = /^\s*(`{3,})/.exec(line)?.[1];
    if (fence !== null) {
      buffer.push(line);
      if (mark !== undefined && mark.length >= fence.length) {
        flush(true);
        fence = null;
      }
      continue;
    }
    if (line.trimStart().startsWith("|")) {
      flush();
      row(line);
      continue;
    }
    reasonColumns = null;
    if (mark !== undefined) {
      flush();
      fence = mark;
      buffer.push(line);
    } else if (line.trim() === "") flush();
    else {
      if (/^\s*(?:[-*]|\d+\.|#+)\s/.test(line)) flush();
      buffer.push(line);
    }
  }
  flush();
  return out;
}

// ─── Detection ───────────────────────────────────────────────────────────────

/** Patterns that each count one write per match. */
const PAYLOAD_WRITES: readonly RegExp[] = [
  /\bblockedReason\\?["']?\s*:/g,
  // A `?blocked=true` or `-d status=blocked` query filter reads; it writes nothing.
  /(?<![?&]|-d )\bstatus\\?["'`]*\s*[:=]\s*\\?["'`]*blocked\b/g,
  /(?<![?&]|-d )\bblocked\\?["'`]*\s*[:=]\s*true\b/g,
];

/** Prose that tells the reader to block. */
const PROSE_WRITES: readonly RegExp[] = [
  /\{blockedReason\}/,
  /`blockedReason`\s+(?:(?:is|starting|of|naming)\s+)?[`"]/,
  /\ba\s+`blockedReason`\s+(?:naming|starting)\b/,
  /\bblock(?:s|ed|ing)?\b[^.|]{0,60}?\bwith\s+`(?:[a-z]+(?:[_-][a-z]+)+\b|[a-z_]+:)/,
  /`[a-z_-]+:`\s+block\b/,
  /\bcreated\s+(?:`blocked`|blocked\b)/,
  /\bblocked\s+`needs-(?:review|plan):`/,
  /\bblocks?\s+the\s+(?:originating\s+)?task\b[^.]*:\s*$/,
  /\bblock\s+instead\s+of\b/,
  /\bescalat\w+\s+(?:via|through)\s+(?:`[^`]*escalation-pattern|\[?escalation-pattern)/,
  /\/tasks\/[:{]id\}?\/fail/,
];

const matches = (re: RegExp, text: string): number =>
  text.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : "g"))
    ?.length ?? 0;

const writeCount = (text: string): number =>
  Math.max(
    ...PAYLOAD_WRITES.map((re) => matches(re, text)),
    PROSE_WRITES.some((re) => re.test(text)) ? 1 : 0,
  );

const fill = (text: string): string =>
  text
    .replaceAll("{METHOD}", "GET")
    .replaceAll("{status}", "403")
    .replaceAll("{status or exit code}", "1")
    .replaceAll("{script}", "scripts/example.sh")
    .replace(/\$?\{[^{}]*\}|<[^<>]*>/g, "example");

/**
 * Codes the segment sends: `reasonCode` followed by a literal value, or by one
 * value per route as `a (review route) | b (plan route)`.
 */
const sentCodes = (text: string): string[] =>
  [
    ...text.matchAll(
      /\breasonCode\\?["'`}*]*(?:\s*[:=]\s*\\?["'`]*|\s*\\?["'`]+)(?:<review route only: )?([a-z]+(?:_[a-z]+)*\b[^"'`\n]*)/g,
    ),
  ].flatMap((m) =>
    (m[1] as string)
      .split("|")
      .map((part) => /^\s*([a-z]+(?:_[a-z]+)*)/.exec(part)?.[1] ?? "")
      .filter((code) => code !== ""),
  );

/** Fixed reason texts the segment names, each with the code the store parses. */
function namedReasons(text: string): { reason: string; code: string }[] {
  const unescaped = text.replaceAll('\\"', '"').replace(/\s*\n\s*/g, " ");
  const literals = [
    ...unescaped.matchAll(/blockedReason"?\s*:\s*"([^"]+)"/g),
    ...unescaped.matchAll(/BLOCK_REASON="([^"]+)"/g),
    ...unescaped.matchAll(/--arg reason "([^"]+)"/g),
    ...unescaped.matchAll(/`"([^`]+)"`/g),
    ...unescaped.matchAll(/`(?:blockedReason:\s+)?([^`]+)`/g),
  ].map((m) => m[1] as string);
  return literals.flatMap((reason) => {
    const code = deriveReasonCode(fill(reason));
    return code === UNCLASSIFIED || code === "none" ? [] : [{ reason, code }];
  });
}

/** In a payload, `{reasonCode}` is the value to fill in, not the field. */
const FIELD = /\breasonCode\b(?!\})/g;

/** What is wrong with one segment; empty when it instructs no write or does so fully. */
function problems({ text, fenced }: Segment): string[] {
  const out: string[] = [];
  const sent = sentCodes(text);
  for (const code of sent)
    if (resolverFor(code) === "unknown") out.push(`unknown code ${code}`);
  const writes = writeCount(text);
  if (writes === 0) return out;
  const mentions = matches(fenced ? FIELD : /\breasonCode\b/, text);
  if (mentions < writes)
    out.push(`${writes} block write(s), ${mentions} reasonCode`);
  for (const { reason, code } of namedReasons(text))
    if (!sent.includes(code)) out.push(`"${reason}" needs reasonCode ${code}`);
  return out;
}

// ─── Sources ─────────────────────────────────────────────────────────────────

const files = [...new Glob("**/*.md").scanSync({ cwd: SRC })]
  .sort()
  .map((file) => ({ file, source: readFileSync(join(SRC, file), "utf8") }));

const isDescriptive = (file: string, text: string): boolean =>
  DESCRIPTIVE.some(([f, snippet]) => f === file && text.includes(snippet));

const detected = files.flatMap(({ file, source }) =>
  segments(source)
    .filter((s) => writeCount(s.text) > 0)
    .map((segment) => ({ file, segment })),
);

const instructions = detected.filter(
  (d) => !isDescriptive(d.file, d.segment.text),
);

// ─── Assertions ──────────────────────────────────────────────────────────────

describe("plugin block instructions", () => {
  it("all send a reasonCode that agrees with the reason text", () => {
    const found = files.flatMap(({ file, source }) =>
      segments(source)
        .filter((s) => !isDescriptive(file, s.text))
        .flatMap((s) =>
          problems(s).map(
            (p) => `${file}: ${p} in: ${s.text.trim().slice(0, 100)}`,
          ),
        ),
    );
    expect(found).toEqual([]);
  });

  it("are actually found", () => {
    expect(instructions.length).toBeGreaterThan(40);
    for (const file of [
      "skills/dev-task/SKILL.md",
      "skills/dev-command/SKILL.md",
      "skills/plan-session/SKILL.md",
      "skills/merge/SKILL.md",
      "skills/patch/SKILL.md",
      "skills/task-store/SKILL.md",
      "skills/error-fix/SKILL.md",
      "skills/security-fix/SKILL.md",
      "skills/duplication-fix/SKILL.md",
      "skills/entropy-fix/SKILL.md",
      "skills/environments-fix/SKILL.md",
      "skills/test-fix/SKILL.md",
      "skills/research-docs/SKILL.md",
      "references/escalation-pattern.md",
      "references/dev-task/non-retryable-failures.md",
      "references/patch/guards-ci.md",
      "references/patch/guards-escalation.md",
      "references/patch/lane-shared.md",
    ])
      expect(instructions.map((i) => i.file)).toContain(file);
  });

  it("exempt only text that is still there", () => {
    const stale = DESCRIPTIVE.filter(
      ([file, snippet]) =>
        !detected.some(
          (d) => d.file === file && d.segment.text.includes(snippet),
        ),
    );
    expect(stale).toEqual([]);
  });

  it("fail when any one reasonCode in a fenced payload is removed", () => {
    let removed = 0;
    for (const { segment } of instructions.filter((i) => i.segment.fenced)) {
      for (const m of segment.text.matchAll(FIELD)) {
        const text =
          segment.text.slice(0, m.index) +
          segment.text.slice(m.index + m[0].length);
        expect(problems({ ...segment, text })).not.toEqual([]);
        removed++;
      }
    }
    expect(removed).toBeGreaterThan(8);
  });

  it("fail when every reasonCode is removed from any instruction", () => {
    for (const { segment } of instructions) {
      const text = segment.text.replaceAll("reasonCode", "");
      expect(problems({ ...segment, text })).not.toEqual([]);
    }
  });
});

describe("block instructions whose reason text is filled in at run time", () => {
  /** No fixed text to parse, so the code each one sends is pinned here. */
  const PINNED: readonly (readonly [
    file: string,
    snippet: string,
    codes: readonly string[],
  ])[] = [
    [
      "skills/merge/SKILL.md",
      'BLOCK_REASON="{BLOCK_REASON}"',
      // The task payload, then the PR-record payload.
      ["post_merge_ci_failed", "post_merge_ci_failed"],
    ],
    [
      "references/dev-task/non-retryable-failures.md",
      '--arg r "$REASON"',
      ["api_call_failed"],
    ],
    [
      "skills/dev-task/SKILL.md",
      "naming the endpoint and status",
      ["api_call_failed"],
    ],
    [
      "skills/dev-command/SKILL.md",
      "naming the endpoint and status",
      ["api_call_failed"],
    ],
  ];

  for (const [file, snippet, codes] of PINNED) {
    it(`${file} sends ${codes[0]}`, () => {
      const found = instructions.filter(
        (i) => i.file === file && i.segment.text.includes(snippet),
      );
      expect(found.map((i) => sentCodes(i.segment.text))).toEqual([[...codes]]);
    });
  }
});

describe("the task-store skill's `other` rule", () => {
  // The store does not check the length, so this sentence alone carries the rule.
  it("allows `other` only when no code fits, with 20 characters of reason", () => {
    const skill = files.find((f) => f.file === "skills/task-store/SKILL.md");
    expect(skill?.source.replace(/\s+/g, " ")).toMatch(
      /Use `other` only when none fits, with reason text of at least 20 characters/,
    );
  });
});

describe("the block-instruction detector", () => {
  const check = (text: string): string[] => problems({ text, fenced: false });

  for (const [name, text] of [
    ["a JSON payload", `-d '{"status": "blocked", "blockedReason": "x"}'`],
    ["a jq body", `jq -n '{status:"blocked", blockedReason:$r}'`],
    ["a PR flag", `-d "{\\"blocked\\": true}"`],
    ["prose naming a value", "PATCH `blockedReason: missing_branch`; stop."],
    ["prose naming a prefix", "block it with `ci_flaky:` and a comment."],
    ["a fail call", "Call `POST /tasks/{id}/fail` with the reason."],
  ] as const) {
    it(`rejects ${name} with no reasonCode`, () => {
      expect(check(text)).not.toEqual([]);
    });
  }

  it("rejects a code that disagrees with the fixed text", () => {
    expect(
      check(
        '{"status":"blocked","blockedReason":"missing_branch","reasonCode":"other"}',
      ),
    ).not.toEqual([]);
  });

  it("rejects a code outside the table", () => {
    expect(
      check(
        '{"status":"blocked","blockedReason":"{reason}","reasonCode":"nope"}',
      ),
    ).not.toEqual([]);
  });

  it("accepts a write with the parsed code", () => {
    expect(
      check(
        '{"status":"blocked","blockedReason":"missing_branch","reasonCode":"invalid_task"}',
      ),
    ).toEqual([]);
    expect(
      check(
        "PATCH `blockedReason: missing_branch`, `reasonCode` `invalid_task`",
      ),
    ).toEqual([]);
  });

  it("ignores text that writes no block", () => {
    expect(check("Show `blockedReason` to the human first.")).toEqual([]);
  });
});
