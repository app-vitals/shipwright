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

const PLUGIN_ROOTS = ["plugins/shipwright", "plugins/shipwright/codex"];
const REAL_ID = "rec123";
const bin = mkdtempSync(join(tmpdir(), "api-id-guard-"));
const calls = join(bin, "calls.log");
const bodies = join(bin, "bodies.log");

function stub(name: string, body: string) {
  writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}
// Logs `METHOD url` per request and answers with CURL_OUTPUT, to `-o` when given.
stub(
  "curl",
  `method=GET; out=/dev/stdout; prev=
for a in "$@"; do
  [[ $prev == -X ]] && method=$a
  [[ $prev == -o ]] && out=$a
  [[ $a == http* ]] && url=$a
  [[ $a == "{"* ]] && printf '%s' "$a" > "${bodies}"
  prev=$a
done
echo "$method $url" >> "${calls}"
echo "\${CURL_OUTPUT:?}" > "$out"`,
);
// Nothing a snippet runs besides curl may reach the network or the worktree.
for (const name of ["git", "bun", "sleep"]) stub(name, "echo '{}'");
stub(
  "gh",
  `if [[ -n \${GH_ERROR:-} ]]; then echo "$GH_ERROR" >&2; exit 1; fi\necho "\${GH_OUTPUT:?}"`,
);
afterAll(() => rmSync(bin, { recursive: true, force: true }));

/** Runs with `set -u`, so a value left to an earlier call is an error. */
function run(
  script: string,
  { agentId = REAL_ID, ghError = "", ghOutput = "{}", curlOutput = "{}" } = {},
) {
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
      CURL_OUTPUT: curlOutput,
    },
    encoding: "utf8",
  });
  const requests = existsSync(calls)
    ? readFileSync(calls, "utf8").trim().split("\n")
    : [];
  return {
    output: `${result.stdout}${result.stderr}`,
    // The last JSON request body sent.
    body: existsSync(bodies) ? readFileSync(bodies, "utf8") : "",
    // Every request in order, as `METHOD url`.
    requests,
    // URLs that take an id; `/prs?repo=` and `/prs/claim` do not.
    sent: requests
      .map((r) => r.replace(/^\S+ /, ""))
      .filter((u) => /\/(prs|tasks|agents)\/(?!claim$)/.test(u)),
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

const SNIPPETS = PLUGIN_ROOTS.flatMap(instructionFiles).flatMap((file) =>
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
    const { output, sent } = run(script, { agentId: "" });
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
    const { output, sent } = run(script, { agentId: "{SHIPWRIGHT_AGENT_ID}" });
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

const MERGE_SKILLS = PLUGIN_ROOTS.map((r) => `${r}/skills/merge/SKILL.md`);

/** The one snippet in `snippets` that contains `marker`. */
function only(snippets: string[], marker: string): string {
  const found = snippets.filter((s) => s.includes(marker));
  expect(found).toHaveLength(1);
  return found[0];
}
const onlyFence = (file: string, marker: string) =>
  only(fences(read(file)), marker);

/** Writes in the given values, then a stock value for every other placeholder. */
const fillWith = (snippet: string, values: Record<string, string>) =>
  fill(
    Object.entries(values).reduce(
      // A function, so `$` in a value is not a replacement pattern.
      (s, [name, value]) => s.replaceAll(`{${name}}`, () => value),
      snippet,
    ),
  );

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
        run(fill(onlyFence(file, marker).replaceAll("{repo}", repo)), {
          ghError,
        });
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
          reasonCode: "squash_merge_failed",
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
        run(fill(onlyFence(file, marker).replaceAll("{id}", runId)), {
          ghOutput,
        });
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

describe.each(PLUGIN_ROOTS)("%s: request bodies", (root) => {
  const STORE_PR = `http://store.invalid/prs/${REAL_ID}`;
  const SHA = "abc1234";

  it("sends ledger evidence literally, running none of it", () => {
    const evidence =
      'it\'s "quoted" at $HOME, `echo ran` and $(echo x)\nline 2 \\n';
    const { body } = run(
      fillWith(
        onlyFence(
          `${root}/references/review/ledger-and-findings.md`,
          "EVIDENCE",
        ),
        { EVIDENCE: evidence, REF: "a.ts:1", DISPOSITION: "resolved" },
      ),
    );
    expect(JSON.parse(body)).toEqual({
      ref: "a.ts:1",
      disposition: "resolved",
      source: "review",
      evidence,
    });
  });

  const reviewStep = (marker: string, reviewState: string) => {
    const spans = curlSpans(read(`${root}/skills/review/SKILL.md`));
    return run(
      fillWith(only(spans, marker), { reviewState, headRefOid: SHA }),
      { agentId: "agent-1" },
    );
  };

  it.each([
    ["approved", { reviewState: "approved" }],
    ["posted", {}],
  ])("Step 11b completes and patches a review that is %s", (state, extra) => {
    const { requests, body } = reviewStep("/complete", state);
    expect(requests).toEqual([
      `POST ${STORE_PR}/complete`,
      `PATCH ${STORE_PR}`,
    ]);
    expect(JSON.parse(body)).toEqual({
      agentId: "agent-1",
      reviewedCommitSha: SHA,
      ...extra,
    });
  });

  it.each(["approved", "posted"])("Step 11 stages a review as %s", (state) => {
    const { requests, body } = reviewStep('"staged": true', state);
    expect(requests).toEqual([`PATCH ${STORE_PR}`]);
    expect(JSON.parse(body)).toEqual({
      staged: true,
      reviewState: state,
      reviewedCommitSha: SHA,
      claimedBy: null,
      claimedAt: null,
      heartbeatAt: null,
      phase: null,
    });
  });

  describe("Step 6b.9 single rerun", () => {
    const file = `${root}/references/patch/guards-ci.md`;
    const check = (signature: string) =>
      run(
        fillWith(onlyFence(file, 'RETRY_REF="ci-retry:'), {
          CI_FAILURE_SIGNATURE: signature,
        }),
        { ghOutput: SHA },
      );

    it("counts an empty signature as already retried, sending nothing", () => {
      const { output, requests } = check("");
      expect(requests).toEqual([]);
      expect(output).toContain("ALREADY_RETRIED=true");
    });

    it("records the marker under the ref the check looks for", () => {
      const { output } = check("build,lint");
      expect(output).toContain("ALREADY_RETRIED=false");
      const ref = output.match(/RETRY_REF=(.*)$/m)?.[1] ?? "";
      expect(ref).toBe(`ci-retry:${SHA}:build,lint`);
      const marker = onlyFence(file, '"ref": "{RETRY_REF}"');
      const { body } = run(fillWith(marker, { RETRY_REF: ref }));
      expect(JSON.parse(body).ref).toBe(ref);
    });
  });
});

describe.each(PLUGIN_ROOTS)("%s: values printed for later calls", (root) => {
  const claimed = { curlOutput: JSON.stringify({ id: "pr-9" }) };
  const tasks = [
    { id: "t1", status: "pr_open" },
    { id: "t2", status: "pr_open" },
    { id: "t3", status: "done" },
  ];
  const merge = "skills/merge/SKILL.md";
  const laneCi = "references/patch/lane-ci.md";

  // `before` sets what the claim calls read from earlier steps.
  it.each([
    {
      file: merge,
      marker: "/prs/claim",
      prints: "PR_RECORD_ID=pr-9",
      stubs: claimed,
      before: "HEAD_SHA_PRE_MERGE=a; PR_AUTHOR=b; HEAD_BRANCH=c",
    },
    {
      file: "references/patch/lane-shared.md",
      marker: "/prs/claim",
      prints: "PR_RECORD_ID=pr-9",
      stubs: claimed,
      before: "PR_AUTHOR=b; PR_HEAD_REF=c; PR_TITLE=d",
    },
    {
      file: merge,
      marker: "TASK_IDS=$(",
      prints: "TASK_IDS=t1 t2",
      stubs: { curlOutput: JSON.stringify({ tasks }) },
    },
    {
      file: merge,
      marker: "SQUASH_SHA=$(",
      prints: "SQUASH_SHA=abc1234",
      stubs: { ghOutput: "abc1234" },
    },
    {
      file: merge,
      marker: "gh run rerun",
      prints: `RERUN_IDS=7 ${REAL_ID}`,
      stubs: {},
    },
    {
      file: "references/patch/verify-ci.md",
      marker: "HEAD_SHA=$(",
      prints: "HEAD_SHA=abc1234",
      stubs: { ghOutput: "abc1234" },
    },
    {
      file: laneCi,
      marker: "RUN_ID=$(",
      prints: "RUN_ID=42",
      stubs: { ghOutput: "42" },
    },
    {
      file: laneCi,
      marker: "CI_FAILURE_SIGNATURE=$(",
      prints: "CI_FAILURE_SIGNATURE=build,lint",
      stubs: { ghOutput: "build,lint" },
    },
  ])("$file prints $prints", ({ file, marker, prints, stubs, before = "" }) => {
    // The claim calls write to a fixed /tmp path; keep it in our own directory.
    const snippet = onlyFence(`${root}/${file}`, marker).replaceAll(
      "/tmp/",
      `${bin}/`,
    );
    const { output } = run(`${before}\n${fill(snippet)}`, stubs);
    expect(output).not.toContain("unbound variable");
    expect(output).toMatch(new RegExp(`^${prints}( |$)`, "m"));
  });
});
