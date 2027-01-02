/**
 * Every block text a current writer produces must classify. The texts are read from the
 * writers' sources, so a new or reworded one fails here until the table names it.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { Glob } from "bun";
import { deriveReasonCode, UNCLASSIFIED } from "./reason-code";

const root = join(import.meta.dir, "../..");

interface Found {
  file: string;
  text: string;
}

function sources(dir: string, pattern: string): [string, string][] {
  return [...new Glob(pattern).scanSync({ cwd: dir })]
    .filter((f) => !f.includes(".test."))
    .sort()
    .map((f) => [
      relative(root, join(dir, f)),
      readFileSync(join(dir, f), "utf8"),
    ]);
}

/** Replace template placeholders with plausible values. */
function fill(text: string): string {
  return text
    .replace(/\{\{?%.*?%\}\}?/g, "example")
    .replaceAll("{METHOD}", "GET")
    .replaceAll("{endpoint}", "/tasks/example")
    .replaceAll("{status}", "403")
    .replaceAll("{script}", "scripts/example.sh")
    .replaceAll("{status or exit code}", "1")
    .replace(/\$?\{[^{}]*\}|<[^<>]*>/g, "example");
}

/** A value that is only a variable or placeholder is not a text of its own. */
const isVariable = (text: string): boolean =>
  /^(\$\w+|\$?\{[^{}]*\})$/.test(text);

// ─── plugin-src/shipwright ───────────────────────────────────────────────────

const PLUGIN_EXTRACTORS: readonly RegExp[] = [
  // `"blockedReason": "…"` and `blockedReason: "…"`
  /blockedReason"?\s*:\s*"([^"\n]*)"/g,
  // `blockedReason: snake_case_token`
  /blockedReason:\s+([a-z]+(?:_[a-z]+)+)\b/g,
  // "`blockedReason` [is|starting] `…`", possibly wrapped over two lines
  /`blockedReason`\s+(?:(?:is|starting)\s+)?`([^`\n]+)`/g,
  // "**`{blockedReason}`**: `"…"`"
  /\{blockedReason\}`\*\*:\s*`"([^"\n]+)"`/g,
  // "blocking again: `…`", possibly wrapped inside the backticks
  /\bblocking again:\s+`([^`]+)`/g,
  // "Append `…` to that block's `blockedReason`"
  /\bappend\s+`([^`]+)`\s+to\s+that\s+block's\s+`blockedReason`/gi,
  // Codes named only in prose: "block the originating task with `…`"
  /\bblock\s+(?:(?:the\s+)?(?:originating\s+)?(?:task|PR)\s+|it\s+)?with\s+`([a-z]+(?:_[a-z]+)+)`/g,
  // Shell variables that are sent as the reason
  /BLOCK_REASON="([^"\n]*)"/g,
  /--arg reason "([^"\n]*)"[^\n]*blockedReason/g,
  // Non-retryable failure shapes
  /`(\{METHOD\} [^`\n]+|\{script\} failed: [^`\n]+)`/g,
];

/** "`{blockedReason}` noting "…"": a note added to a lane's reason, not a reason itself. */
const NOTE_EXTRACTOR = /`\{blockedReason\}`\s+noting\s+"([^"]+)"/g;

const unwrap = (text: string): string => text.replace(/\s*\n\s*/g, " ");

/** Table rows under a header naming `{blockedReason}`: its quoted cell. */
function tableReasons(source: string): string[] {
  const out: string[] = [];
  let column = -1;
  for (const line of source.split("\n")) {
    if (!line.startsWith("|")) {
      column = -1;
      continue;
    }
    const cells = line.split("|").map((c) => c.trim());
    const header = cells.indexOf("`{blockedReason}`");
    if (header >= 0) column = header;
    else if (column >= 0) {
      const m = /^`"(.+)"`$/.exec(cells[column] ?? "");
      if (m) out.push(m[1] as string);
    }
  }
  return out;
}

function pluginTexts(source: string): string[] {
  const unescaped = source.replaceAll('\\"', '"');
  const raw = [
    ...PLUGIN_EXTRACTORS.flatMap((re) =>
      [...unescaped.matchAll(re)].map((m) => m[1] as string),
    ),
    ...tableReasons(unescaped),
  ];
  return (
    raw
      // "a (review route) | needs-plan: b (plan route)" holds two texts
      .flatMap((t) => t.split(" | "))
      .map((t) => unwrap(t.replace(/^<review route only: /, "")).trim())
      .filter((t) => !isVariable(t))
  );
}

const pluginSources = sources(
  join(root, "plugin-src/shipwright"),
  "**/*.{md,ts,json}",
);

const pluginFound: Found[] = pluginSources.flatMap(([file, source]) =>
  pluginTexts(source).map((text) => ({ file, text })),
);

const pluginNotes: Found[] = pluginSources.flatMap(([file, source]) =>
  [...source.matchAll(NOTE_EXTRACTOR)].map((m) => ({
    file,
    text: unwrap(m[1] as string),
  })),
);

// ─── agent/src/coding ────────────────────────────────────────────────────────

const agentSources = sources(join(root, "agent/src/coding"), "**/*.ts");

const agentConstants = new Map(
  agentSources.flatMap(([, source]) =>
    [...source.matchAll(/const (\w+_REASON_PREFIX)\s*=\s*"([^"]+)"/g)].map(
      (m) => [m[1] as string, m[2] as string] as const,
    ),
  ),
);

const agentFound: Found[] = agentSources.flatMap(([file, source]) =>
  [
    // Literal `blockedReason:` values, and templates built on a reason prefix.
    ...source.matchAll(/blockedReason:\s*"([^"\n]+)"/g),
    ...source.matchAll(/blockedReason:\s*`([^`]+)`/g),
    ...source.matchAll(/reason:\s*`(\$\{\w+_REASON_PREFIX\}[^`]*)`/g),
  ].map((m) => ({
    file,
    text: (m[1] as string).replace(
      /\$\{(\w+_REASON_PREFIX)\}/g,
      (all, name: string) => agentConstants.get(name) ?? all,
    ),
  })),
);

// ─── @app-vitals/agent-admin repo-removal reasons ────────────────────────────

const adminPackage = dirname(
  Bun.resolveSync("@app-vitals/agent-admin/package.json", join(root, "admin")),
);

const removalFound: Found[] = sources(
  join(adminPackage, "src"),
  "**/*.ts",
).flatMap(([file, source]) =>
  [
    ...source.matchAll(
      /function \w+BlockReason\(repo: string\): string \{\s*return `([^`]+)`;/g,
    ),
  ].map((m) => ({
    file,
    text: (m[1] as string).replace(/\$\{repo\}/g, "acme/widgets"),
  })),
);

// ─── Assertions ──────────────────────────────────────────────────────────────

const unclassified = (found: readonly Found[]): string[] =>
  found
    .filter((f) => deriveReasonCode(fill(f.text)) === UNCLASSIFIED)
    .map((f) => `${f.file}: ${f.text}`);

const codesOf = (found: readonly Found[]): Set<string> =>
  new Set(found.map((f) => deriveReasonCode(fill(f.text))));

describe("plugin block texts", () => {
  it("all classify", () => {
    expect(unclassified(pluginFound)).toEqual([]);
  });

  it("are actually found, including those named only in prose", () => {
    expect(pluginFound.length).toBeGreaterThan(40);
    const texts = pluginFound.map((f) => f.text);
    for (const text of [
      "plan_session_account_unclear",
      "plan_session_invalid_session_slug",
      "missing_branch",
      "missing_command",
      "{METHOD} {endpoint} returned {status}",
      "{script} failed: {status or exit code}",
      "ci_needs_human: {reason}",
      "ci_flaky: {failing check} failed again after it was already retried once at {HEAD_SHA}; no new commit since",
      "; finding withheld for privacy",
    ])
      expect(texts).toContain(text);
    for (const code of [
      "main_red",
      "external_ci",
      "ci_flaky",
      "merge_conflict",
      "review_finding_fix_blocked",
      "ci_fix_blocked",
      "withheld_for_privacy",
      "post_merge_ci_failed",
      "squash_merge_failed",
      "branch_protection",
      "needs_review",
      "needs_plan",
      "plan_contradiction",
      "methodology_failed",
    ])
      expect(codesOf(pluginFound)).toContain(code);
  });
});

describe("plugin notes added to a lane's reason", () => {
  it("are found, and every lane's reason still classifies with one", () => {
    expect(pluginNotes.map((n) => n.text)).toEqual([
      "no parseable status after retry",
    ]);
    const laneReasons = pluginFound.filter((f) =>
      f.file.endsWith("references/patch/lane-shared.md"),
    );
    expect(laneReasons.length).toBe(3);
    expect(
      unclassified(
        laneReasons.flatMap((lane) =>
          pluginNotes.map((note) => ({
            file: note.file,
            text: `${lane.text} (${note.text})`,
          })),
        ),
      ),
    ).toEqual([]);
  });
});

describe("agent block texts", () => {
  it("all classify", () => {
    expect(unclassified(agentFound)).toEqual([]);
    expect(codesOf(agentFound)).toEqual(
      new Set(["orphaned", "patch_no_progress"]),
    );
  });

  it("come only from the known writers", () => {
    // A new file or call that blocks something must be added to the scan above.
    const code = agentSources.map(
      ([file, s]) => [file, s.replace(/^\s*(\/\/|\*|\/\*).*$/gm, "")] as const,
    );
    expect(
      code
        .filter(([, s]) => /\bblocked:\s*true\b|\.blockPr\(/.test(s))
        .map(([file]) => file),
    ).toEqual([
      "agent/src/coding/check-helpers.ts",
      "agent/src/coding/loop-orchestrator.ts",
      "agent/src/coding/pr-state-reconciler.ts",
    ]);
    // The one caller passes the patch no-progress reason scanned above.
    expect(code.flatMap(([, s]) => s.match(/\.blockPr\(/g) ?? []).length).toBe(
      1,
    );
    expect(code.map(([, s]) => s).join("\n")).toMatch(
      /\.blockPr\([^)]*"patch_no_progress"/,
    );
  });
});

describe("repo-removal block texts", () => {
  it("all classify as access_required", () => {
    expect(removalFound.length).toBeGreaterThanOrEqual(3);
    expect(codesOf(removalFound)).toEqual(new Set(["access_required"]));
  });
});
