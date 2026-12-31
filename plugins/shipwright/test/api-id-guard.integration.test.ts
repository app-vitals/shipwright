/**
 * Runs every documented snippet that puts an id in an API path in a real bash,
 * with `curl` recording the URLs it is given, to show that an empty or unfilled
 * id stops the request and that no value is expected from an earlier call.
 */

import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  curlSpans,
  fences,
  ID_IN_PATH,
  instructionFiles,
  read,
} from "./api-id-snippets.ts";

const REAL_ID = "rec123";
const bin = mkdtempSync(join(tmpdir(), "api-id-guard-"));
const calls = join(bin, "calls.log");
const bodies = join(bin, "bodies.log");

function stub(name: string, body: string) {
  writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}
stub(
  "curl",
  `for a in "$@"; do [[ $a == http* ]] && echo "$a" >> "${calls}"; [[ $a == "{"* ]] && printf '%s' "$a" > "${bodies}"; done\necho '{}'`,
);
// Nothing a snippet runs besides curl may reach the network or the worktree.
for (const name of ["git", "bun", "sleep"]) stub(name, "echo '{}'");
stub(
  "gh",
  `if [[ -n \${GH_ERROR:-} ]]; then echo "$GH_ERROR" >&2; exit 1; fi\necho "\${GH_OUTPUT:?}"`,
);
afterAll(() => rmSync(bin, { recursive: true, force: true }));

/** Runs with `set -u`, so a value left to an earlier call is an error. */
function run(script: string, agentId = REAL_ID, ghError = "", ghOutput = "{}") {
  rmSync(calls, { force: true });
  rmSync(bodies, { force: true });
  const result = spawnSync("bash", ["-u", "-c", script], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: bin,
      CLAUDE_PLUGIN_ROOT: bin,
      PLUGIN_ROOT: bin,
      SHIPWRIGHT_TASK_STORE_URL: "http://store.invalid",
      SHIPWRIGHT_TASK_STORE_TOKEN: "test-token",
      SHIPWRIGHT_API_URL: "http://api.invalid",
      SHIPWRIGHT_AGENT_API_KEY: "test-key",
      SHIPWRIGHT_AGENT_ID: agentId,
      GH_ERROR: ghError,
      GH_OUTPUT: ghOutput,
    },
    encoding: "utf8",
  });
  const urls = existsSync(calls)
    ? readFileSync(calls, "utf8").trim().split("\n")
    : [];
  return {
    output: `${result.stdout}${result.stderr}`,
    // The last JSON request body sent.
    body: existsSync(bodies) ? readFileSync(bodies, "utf8") : "",
    // Calls that take an id; `/prs?repo=` and `/prs/claim` do not.
    sent: urls.filter((u) => /\/(prs|tasks|agents)\/(?!claim$)/.test(u)),
  };
}

/** Variables whose value ends up as the id in a request path. */
function idVars(snippet: string): string[] {
  const names = [...snippet.matchAll(ID_IN_PATH)].map((m) => {
    const name = m[1].replace(/[${}]/g, "");
    const list = snippet.match(new RegExp(`for ${name} in \\$(\\w+)`))?.[1];
    return list ?? name;
  });
  return [...new Set(names)];
}

const assignment = (name: string) =>
  new RegExp(`(^|[\\s;])${name}="\\{[^}"]*\\}"`, "m");
const assign = (snippet: string, name: string, value: string) =>
  snippet.replace(assignment(name), `$1${name}="${value}"`);

/** Writes a value for every `{placeholder}`, as the agent would. */
const fill = (snippet: string) =>
  snippet.replace(/(?<!\$)\{[A-Za-z][\w.-]*(?: [\w.-]+)*\}/g, (placeholder) =>
    /^\{(id|\w*RECORD_ID|TASK_IDS)\}$/.test(placeholder) ? REAL_ID : "7",
  );

/** Guarded values other than ids that the snippet takes from an earlier call. */
const guardedValues = (snippet: string) =>
  [...snippet.matchAll(/\[\[ \$(\w+) == \[!\{\]\* \]\]/g)]
    .map((m) => m[1])
    .filter(
      (name) =>
        !idVars(snippet).includes(name) && assignment(name).test(snippet),
    );

const SNIPPETS = ["plugins/shipwright", "plugins/shipwright/codex"]
  .flatMap(instructionFiles)
  .flatMap((file) =>
    [...fences(read(file)), ...curlSpans(read(file))]
      .filter((s) => idVars(s).length > 0)
      .map((s, i): [string, string] => [`${file} #${i + 1}`, s]),
  );

describe("id-in-path snippets, run in bash", () => {
  it("finds snippets to run (the scan is not vacuous)", () => {
    expect(SNIPPETS.length).toBeGreaterThan(60);
  });

  it.each(SNIPPETS)("%s: sends nothing with an empty id", (_label, snippet) => {
    const ids = idVars(snippet);
    const script = fill(ids.reduce((s, id) => assign(s, id, ""), snippet));
    const { output, sent } = run(script, "");
    expect(sent).toEqual([]);
    for (const id of ids) {
      expect(output).toMatch(new RegExp(`${id}\\b.* (is|are) empty - not `));
    }
  });

  it.each(SNIPPETS)("%s: sends nothing with an unfilled id", (_l, snippet) => {
    const ids = idVars(snippet);
    // Shield the ids from fill(), then put the placeholders back.
    const shielded = ids.reduce((s, id) => assign(s, id, `@${id}@`), snippet);
    const script = ids.reduce(
      (s, id) => s.replaceAll(`@${id}@`, `{${id}}`),
      fill(shielded),
    );
    const { output, sent } = run(script, "{SHIPWRIGHT_AGENT_ID}");
    expect(sent).toEqual([]);
    expect(output).toMatch(/ (is|are) empty - not /);
  });

  it.each(SNIPPETS)(
    "%s: sends the request, needing nothing from an earlier call",
    (_l, snippet) => {
      const { output, sent } = run(fill(snippet));
      expect(output).not.toContain("unbound variable");
      expect(sent.length).toBeGreaterThan(0);
      for (const url of sent) {
        expect(url).toMatch(/\/(prs|tasks|agents)\/rec123(\/|\?|$)/);
      }
    },
  );

  const guarded = SNIPPETS.flatMap(([label, snippet]) =>
    guardedValues(snippet).map((name): [string, string, string] => [
      label,
      name,
      snippet,
    ]),
  );

  it("covers the values merge carries between calls", () => {
    const names = new Set(guarded.map(([, name]) => name));
    expect([...names]).toEqual(
      expect.arrayContaining(["SQUASH_SHA", "headRefOid", "HEAD_SHA"]),
    );
  });

  it.each(guarded)(
    "%s: sends nothing with an empty %s",
    (_l, name, snippet) => {
      const { output, sent } = run(fill(assign(snippet, name, "")));
      expect(sent).toEqual([]);
      expect(output).toMatch(new RegExp(`${name} is empty - not `));
    },
  );
});

const MERGE_SKILLS = [
  "plugins/shipwright/skills/merge/SKILL.md",
  "plugins/shipwright/codex/skills/merge/SKILL.md",
];

/** The one bash block of `file` that contains `marker`. */
function onlyFence(file: string, marker: string): string {
  const found = fences(read(file)).filter((s) => s.includes(marker));
  expect(found).toHaveLength(1);
  return found[0];
}

describe("merge failure reason", () => {
  it("falls back to a stated reason when no merge output was captured", () => {
    const [, snippet] =
      SNIPPETS.find(([, s]) => s.includes("Squash merge failed")) ?? [];
    expect(snippet).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell text, not JS interpolation
      "Squash merge failed — ${MERGE_OUTPUT:-no output captured}",
    );
    expect(snippet).toContain('MERGE_OUTPUT=$(cat "/tmp/merge_output_');
  });

  describe.each(MERGE_SKILLS)(
    "%s: Step 3b snippets, each in its own bash",
    (file) => {
      // The snippets hand over through a fixed /tmp path; a unique repo name keeps it ours.
      const repo = basename(bin);
      const outputFile = `/tmp/merge_output_${repo}_7.txt`;
      afterEach(() => rmSync(outputFile, { force: true }));

      const step = (marker: string, ghError: string) =>
        run(
          fill(onlyFence(file, marker).replaceAll("{repo}", repo)),
          REAL_ID,
          ghError,
        );
      const failMerge = (ghError: string) => {
        expect(step("gh pr merge", ghError).output).toContain("MERGE_EXIT=1");
        return step("IS_BRANCH_PROTECTION_BLOCK=true", ghError).output;
      };

      it("classifies the branch policy message as a protection block", () => {
        const output = failMerge(
          "GraphQL: the base branch policy prohibits the merge. (mergePullRequest)",
        );
        expect(output).toContain("IS_BRANCH_PROTECTION_BLOCK=true");
      });

      it("carries any other error text into blockedReason", () => {
        const error = 'GraphQL: "main" was modified.\nTry the merge again.';
        expect(failMerge(error)).toContain("IS_BRANCH_PROTECTION_BLOCK=false");
        const { body } = step("Squash merge failed", error);
        expect(JSON.parse(body)).toEqual({
          blocked: true,
          blockedReason: `Squash merge failed — ${error}`,
        });
      });
    },
  );
});

describe.each(MERGE_SKILLS)(
  "%s: Step 4a snippets, each in its own bash",
  (file) => {
    // The snippets hand over through a fixed /tmp path; a unique run id keeps it ours.
    const runId = basename(bin);
    afterEach(() => rmSync(`/tmp/merge_run_${runId}.json`, { force: true }));

    it("sends the failed job names read by the classify call", () => {
      const step = (marker: string, ghOutput?: string) =>
        run(
          fill(onlyFence(file, marker).replaceAll("{id}", runId)),
          REAL_ID,
          "",
          ghOutput,
        );
      const job = (name: string, conclusion: string) => ({
        name,
        conclusion,
        steps: [{ name: "run", conclusion }],
      });
      step(
        "classify-ci-failure.ts",
        JSON.stringify({
          conclusion: "failure",
          jobs: [job("build", "success"), job("lint", "failure")],
        }),
      );
      const { body } = step("failedJobNames:");
      expect(JSON.parse(body).ciResults[0].failedJobNames).toEqual(["lint"]);
    });
  },
);
