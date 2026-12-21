import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..");
const srcDir = join(root, "plugin-src/shipwright");
const allowlist = JSON.parse(
  readFileSync(join(import.meta.dir, "neutral-wording-allowlist.json"), "utf8"),
) as { entries: { file: string; line: string; reason: string }[] };

// Literals that must be written as target-keyed tags in the neutral source.
const REPLACED = [
  { literal: /CLAUDE\.md/, tag: "{% context_file %}" },
  { literal: /Claude Code/, tag: "{% product %}" },
  { literal: /\$ARGUMENTS\b/, tag: "{% args %}" },
];

// Target-specific constructs that must live in fragments/claude/<name>.md and
// be pulled in with `{% include <name> %}`, never written in the neutral source.
const FORBIDDEN = [
  "Claude",
  "CLAUDE.md",
  ".claude/",
  "CLAUDE_PLUGIN_ROOT",
  "subagent_type",
  "AskUserQuestion",
  "Agent tool",
  "run_in_background",
  "ScheduleWakeup",
  "claude -p",
  "SendMessage",
  "Monitor",
  "Skill tool",
];

function* markdownFiles(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* markdownFiles(p);
    else if (e.name.endsWith(".md")) yield p;
  }
}

type Join = { at: number; text: string; cut: number };

// Joins each non-blank line to the next non-blank line with one space, the
// same text a whitespace collapse of the file produces at that line break.
// `cut` is the index of the joining space; `at` is the first line's index.
function* wrappedJoins(lines: string[]): Generator<Join> {
  const kept = lines
    .map((text, at) => ({ at, text: text.trim() }))
    .filter((l) => l.text.length > 0);
  for (let k = 0; k + 1 < kept.length; k++) {
    const a = kept[k].text;
    yield { at: kept[k].at, text: `${a} ${kept[k + 1].text}`, cut: a.length };
  }
}

// True when an occurrence of `word` in the joined text spans the line break.
function wrapsAcross({ text, cut }: Join, word: string): boolean {
  for (let i = text.indexOf(word); i !== -1; i = text.indexOf(word, i + 1)) {
    if (i <= cut && i + word.length > cut + 1) return true;
  }
  return false;
}

describe("plugin-src neutral wording", () => {
  test("allowlist entries state a reason", () => {
    for (const e of allowlist.entries)
      expect(e.reason.length).toBeGreaterThan(0);
  });

  test("replaced literals appear only on allowlisted lines", () => {
    const offenders: string[] = [];
    for (const file of markdownFiles(srcDir)) {
      const rel = relative(srcDir, file);
      const allowed = allowlist.entries
        .filter((e) => e.file === rel)
        .map((e) => new RegExp(e.line));
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((text, i) => {
          for (const { literal, tag } of REPLACED) {
            if (literal.test(text) && !allowed.some((re) => re.test(text))) {
              offenders.push(`${rel}:${i + 1} use ${tag}`);
            }
          }
        });
    }
    expect(offenders).toEqual([]);
  });

  test("target-specific constructs appear only on allowlisted lines", () => {
    const offenders: string[] = [];
    for (const file of markdownFiles(srcDir)) {
      const rel = relative(srcDir, file);
      const allowed = allowlist.entries
        .filter((e) => e.file === rel)
        .map((e) => new RegExp(e.line));
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((text, i) => {
        for (const word of FORBIDDEN) {
          if (text.includes(word) && !allowed.some((re) => re.test(text))) {
            offenders.push(`${rel}:${i + 1} move "${word}" into an include`);
          }
        }
      });
      // Whitespace-collapsed scan: a construct wrapped across lines
      // ("Agent" / "tool") is invisible to the per-line check above.
      for (const join of wrappedJoins(lines)) {
        for (const word of FORBIDDEN) {
          if (
            wrapsAcross(join, word) &&
            !allowed.some((re) => re.test(join.text))
          ) {
            offenders.push(
              `${rel}:${join.at + 1} move wrapped "${word}" into an include`,
            );
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the collapsed scan catches a construct wrapped across lines", () => {
    const lines = ["failure of the Agent", "  tool dispatch", "", "claude", "-p"];
    const hits = [...wrappedJoins(lines)].flatMap((join) =>
      FORBIDDEN.filter((w) => wrapsAcross(join, w)).map(
        (w) => `${join.at}:${w}`,
      ),
    );
    expect(hits).toEqual(["0:Agent tool", "3:claude -p"]);
  });

  test("every include names an existing claude fragment", () => {
    const fragDir = join(root, "plugin-src/fragments/claude");
    const missing: string[] = [];
    for (const file of markdownFiles(srcDir)) {
      for (const m of readFileSync(file, "utf8").matchAll(
        /\{%\s*include\s+([\w-]+)\s*%\}/g,
      )) {
        if (!existsSync(join(fragDir, `${m[1]}.md`)))
          missing.push(`${relative(srcDir, file)}: ${m[1]}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
