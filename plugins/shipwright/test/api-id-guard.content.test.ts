/**
 * Content tests: every task-store or agent API call in the patch, review and
 * merge instructions that puts an id in the path must set and check that id in
 * the same shell call. Shell variables do not survive between Bash calls, so an
 * id extracted earlier is empty by the time of the request.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const ROOTS = [
  "plugin-src/shipwright",
  "plugins/shipwright",
  "plugins/shipwright/codex",
];

function instructionFiles(root: string): string[] {
  const inDir = (dir: string) =>
    readdirSync(join(REPO_ROOT, root, dir))
      .filter((f) => f.endsWith(".md"))
      .map((f) => `${root}/${dir}/${f}`);
  return [
    ...["patch", "review", "merge"].map((s) => `${root}/skills/${s}/SKILL.md`),
    ...inDir("references/patch"),
    ...inDir("references/review"),
    `${root}/references/escalation-pattern.md`,
    `${root}/references/reviews-schema.md`,
    `${root}/references/methodology-contracts/patch.md`,
  ];
}

const FILES = ROOTS.flatMap(instructionFiles);
const read = (file: string) => readFileSync(join(REPO_ROOT, file), "utf8");

/** `/prs/$X`, `/tasks/${X}`, `/agents/{x}`: an id segment in a request path. */
const ID_IN_PATH = /\/(?:prs|tasks|agents)\/(\$\{?\w+\}?|\{[\w. -]+\})/g;

const guardFor = (name: string) => `[[ $${name} == [!{]* ]]`;

/** Problems with the id-in-path calls of one shell snippet. */
function problems(snippet: string): string[] {
  const found: string[] = [];
  for (const match of snippet.matchAll(ID_IN_PATH)) {
    const id = match[1];
    if (!id.startsWith("$")) {
      found.push(`${match[0]}: placeholder written straight into the path`);
      continue;
    }
    const name = id.replace(/[${}]/g, "");
    const before = snippet.slice(0, match.index);
    // A loop variable is safe when the list it splits is set and checked.
    const list = before.match(new RegExp(`for ${name} in \\$(\\w+)`))?.[1];
    const source = list ?? name;
    if (!before.includes(guardFor(source))) {
      found.push(`${match[0]}: no guard for ${source} before the call`);
    }
    // The agent id is an environment variable, present in every shell.
    if (
      source !== "SHIPWRIGHT_AGENT_ID" &&
      !new RegExp(`(^|[\\s;])${source}="`, "m").test(before)
    ) {
      found.push(`${match[0]}: ${source} is not set in this call`);
    }
  }
  return found;
}

const FENCE = /^([ \t]*)```(?:bash|sh)[ \t]*\n([\s\S]*?)^\1```[ \t]*$/gm;
const fences = (md: string) => [...md.matchAll(FENCE)].map((m) => m[2]);
const prose = (md: string) => md.replace(FENCE, "");
const curlSpans = (md: string) =>
  [...prose(md).matchAll(/`([^`]*\bcurl\b[^`]*)`/g)].map((m) => m[1]);

describe("id-in-path API calls in patch, review and merge instructions", () => {
  it("finds calls to check (the scan is not vacuous)", () => {
    const calls = FILES.flatMap((f) =>
      [...fences(read(f)), ...curlSpans(read(f))].flatMap((s) => [
        ...s.matchAll(ID_IN_PATH),
      ]),
    );
    expect(calls.length).toBeGreaterThan(90);
  });

  it.each(FILES)("%s: every bash block guards its ids", (file) => {
    expect(fences(read(file)).flatMap(problems)).toEqual([]);
  });

  it.each(FILES)("%s: every inline curl command guards its ids", (file) => {
    expect(curlSpans(read(file)).flatMap(problems)).toEqual([]);
  });

  it.each(FILES)("%s: prose naming such a call states the rule", (file) => {
    const md = read(file);
    const named = /\b(GET|POST|PATCH)\b[^`\n]*\/(prs|tasks|agents)\/[{$]/.test(
      prose(md),
    );
    if (named) expect(md).toContain("same Bash call");
  });
});

describe("agent config reads", () => {
  it.each(FILES)("%s: uses SHIPWRIGHT_AGENT_ID only", (file) => {
    const md = read(file);
    for (const m of md.matchAll(/\/agents\/([^/\s"`]+)\/config/g)) {
      // `:id` is route notation in historical notes, not a call.
      if (m[1] !== ":id") expect(m[1]).toBe("$SHIPWRIGHT_AGENT_ID");
    }
    const bare = md.replaceAll("no `AGENT_ID` variable", "");
    expect(bare).not.toMatch(/(?<![A-Z_])AGENT_ID\b/);
    if (md.includes("/agents/$SHIPWRIGHT_AGENT_ID/config")) {
      expect(md).toContain("no `AGENT_ID` variable");
    }
  });
});
