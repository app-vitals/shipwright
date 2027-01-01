/**
 * benchmark:score end to end on the fixture set: real git and files, records
 * written by the test, and a double in place of the judge's model client.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ClientRunner } from "./client-command.ts";
import { buildFixture, FIXTURE_REPO_URL } from "./fixture.ts";
import { createRun, type Manifest } from "./manifest.ts";
import { type UnitRecord, writeRecord } from "./record.ts";
import type { ReviewerFiles } from "./reviewers.ts";
import { scoreCommand } from "./score.ts";
import { loadSet } from "./set-loader.ts";
import { tempDir, writeFiles } from "./test-plugin.ts";

// Each judged case prepares a real checkout.
setDefaultTimeout(60_000);

const SECRET = "made-up-token-0123456789";
const PATH = process.env.PATH ?? "";
const RUN = "20270101T120000Z-abcd1234";

const scratch = realpathSync(tempDir());
const fixtureRepo = join(scratch, "repo");
const overrides = JSON.stringify({ [FIXTURE_REPO_URL]: fixtureRepo });
const reviewerFiles = { localFile: join(scratch, "no-local-reviewers.json") };
const fixture = loadSet("fixture");
if (!fixture.ok) throw new Error("the fixture set does not load");

let resultsDir: string;
let count = 0;
beforeAll(() => {
  buildFixture(fixtureRepo);
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => {
  resultsDir = join(scratch, `results-${count++}`);
});

const manifest: Manifest = {
  runId: RUN,
  set: { id: "fixture", hash: fixture.set.contentHash },
  cases: fixture.cases.map((c) => c.id),
  reviewers: [
    { id: "baseline", type: "benchmark-baseline:reviewer", promptVersion: "v" },
  ],
  models: ["sonnet"],
  repetitions: 1,
};

const record = (caseId: string): UnitRecord => ({
  runId: RUN,
  caseId,
  reviewerId: "baseline",
  model: "sonnet",
  repetition: 1,
  setId: "fixture",
  setHash: manifest.set.hash,
  promptVersion: "v",
  spendComplete: true,
  versions: { harness: "1", plugin: null, client: "9" },
  attempts: [],
  status: "ok",
  rawResponse: JSON.stringify({
    findings:
      caseId === "case-001"
        ? [
            {
              title: "Reads past the end",
              file: "src/price.ts",
              line: 8,
              severity: "critical",
              confidence: 95,
              description: "One index too far.",
            },
          ]
        : [],
    recommendation: "COMMENT",
  }),
  reportedModel: "model-reported",
  usage: {
    inputTokens: 1,
    outputTokens: 1,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
  },
  costUsd: 0.01,
  wallTimeMs: 10,
  error: null,
});

/** A finished run of the fixture set, written where the command reads it. */
function writeRun(dir: string, cases = manifest.cases) {
  createRun(join(dir, RUN), manifest);
  for (const id of cases) writeRecord(dir, record(id));
}

function judgeClient() {
  const calls: string[][] = [];
  const runClient: ClientRunner = async ({ argv }) => {
    calls.push(argv);
    const stdout = [
      { type: "system", subtype: "init", model: "judge-reported" },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        result: '{"decision":"yes"}',
        total_cost_usd: 0.01,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n");
    return { exitCode: 0, stderr: "", timedOut: false, stdout };
  };
  return { calls, runClient };
}

async function score(
  args: string[],
  runClient = judgeClient().runClient,
  env: Record<string, string> = {
    PATH,
    SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN: SECRET,
  },
  files: ReviewerFiles = reviewerFiles,
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await scoreCommand(args, {
    env,
    reviewerFiles: files,
    claudePath: "/opt/tools/claude",
    runClient,
    overrides,
    parentDir: scratch,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const args = (...extra: string[]) => [
  RUN,
  "--results-dir",
  resultsDir,
  ...extra,
];
const readScores = () =>
  JSON.parse(readFileSync(join(resultsDir, RUN, "scores.json"), "utf8"));

/** Every file below `dir`, by path. */
const tree = (dir: string) =>
  (readdirSync(dir, { recursive: true }) as string[]).sort();

describe("benchmark:score", () => {
  test("writes the scores and a check file, and no credential", async () => {
    writeRun(resultsDir);
    const result = await score(args("--group", "all-of-them=baseline"));
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const scores = readScores();
    expect(scores.set.id).toBe("fixture");
    expect(scores.set.hash).toBe(manifest.set.hash);
    expect(scores.judge.reportedModels).toEqual(["judge-reported"]);
    const row = scores.views[0].rows.find(
      (r: { reviewer: string }) => r.reviewer === "baseline",
    );
    expect(row.catchRate.mean).toBe(0.5);
    expect(existsSync(join(resultsDir, RUN, "judge-check.json"))).toBeTrue();
    for (const name of tree(resultsDir)) {
      const path = join(resultsDir, name);
      if (name.endsWith(".json"))
        expect(readFileSync(path, "utf8")).not.toContain(SECRET);
    }
    expect(result.out).not.toContain(SECRET);
  });

  test("re-scoring needs no judge call and no credential", async () => {
    writeRun(resultsDir);
    const first = judgeClient();
    await score(args(), first.runClient);
    expect(first.calls.length).toBeGreaterThan(0);
    const before = readScores();

    const second = judgeClient();
    const result = await score(args(), second.runClient, { PATH });
    expect(result.code).toBe(0);
    expect(second.calls).toEqual([]);
    expect(readScores()).toEqual(before);
  });

  /** The views of the run, scored with one publishable reviewer registered. */
  async function viewsWith(entry: {
    id: string;
    type: string;
    plugin: { path: string };
  }) {
    writeRun(resultsDir);
    const file = join(scratch, "publishable-reviewers.json");
    writeFileSync(
      file,
      JSON.stringify({ reviewers: [{ ...entry, publishable: true }] }),
    );
    const result = await score(args(), undefined, undefined, { file });
    expect(result.err).toBe("");
    return readScores().views;
  }
  const baseline = {
    id: "baseline",
    type: "benchmark-baseline:reviewer",
    plugin: { path: join(import.meta.dir, "../baseline") },
  };

  test("takes publishability from the reviewers file", async () => {
    const [all, publishable] = await viewsWith(baseline);
    expect(publishable.name).toBe("publishable");
    expect(publishable.rows).toEqual(all.rows);
  });

  for (const [name, entry] of [
    [
      "its id as another type",
      {
        ...baseline,
        type: "shipwright:code-reviewer",
        plugin: { path: join(import.meta.dir, "../../plugins/shipwright") },
      },
    ],
    ["only another id", { ...baseline, id: "someone-else" }],
  ] as const)
    test(`does not publish a reviewer when the file holds ${name}`, async () => {
      const views = await viewsWith(entry);
      expect(views.map((v: { name: string }) => v.name)).toEqual(["all"]);
    });

  test("scores against the set as it is now, and says both hashes", async () => {
    const runHash = "sha256:as-it-was-run";
    createRun(join(resultsDir, RUN), {
      ...manifest,
      set: { id: "fixture", hash: runHash },
    });
    for (const id of manifest.cases) writeRecord(resultsDir, record(id));
    const result = await score(args());
    expect(result.out).toContain("the set changed since the run");
    expect(readScores().set).toMatchObject({
      hash: manifest.set.hash,
      runHash,
    });
  });

  test("reads the marks of the check file and keeps the file", async () => {
    writeRun(resultsDir);
    await score(args());
    const path = join(resultsDir, RUN, "judge-check.json");
    const file = JSON.parse(readFileSync(path, "utf8"));
    for (const decision of file.decisions) decision.verdict = "agree";
    writeFileSync(path, JSON.stringify(file));

    await score(args());
    expect(readScores().views[0].judgeCheck).toEqual({
      checked: true,
      agreed: 1,
      sample: 1,
      rate: 1,
    });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(file);
  });

  test("refuses a run that lacks units, and writes nothing", async () => {
    writeRun(resultsDir, manifest.cases.slice(1));
    const before = tree(resultsDir);
    const result = await score(args());
    expect(result.code).toBe(1);
    expect(result.err).toContain("--resume");
    expect(tree(resultsDir)).toEqual(before);
  });

  for (const [name, extra] of [
    ["an unknown reviewer", "pair=baseline,nobody"],
    ["a reviewer's name", "baseline=baseline"],
    ["no members", "pair="],
  ] as const)
    test(`refuses a group with ${name}`, async () => {
      writeRun(resultsDir);
      const result = await score(args("--group", extra));
      expect(result.code).not.toBe(0);
      expect(existsSync(join(resultsDir, RUN, "scores.json"))).toBeFalse();
    });

  test("exits 2 on wrong arguments", async () => {
    expect((await score([])).code).toBe(2);
    expect((await score(["a", "b"])).code).toBe(2);
    expect((await score(["../x"])).code).toBe(2);
  });
});

describe("a path git would track", () => {
  const repository = (gitignore: string) => {
    const dir = join(scratch, `repository-${count++}`);
    mkdirSync(dir);
    const git = (...a: string[]) =>
      expect(
        Bun.spawnSync(["git", "-C", dir, ...a], {
          env: { ...process.env },
        }).exitCode,
      ).toBe(0);
    git("init", "--quiet", "--template=");
    writeFiles(dir, { ".gitignore": gitignore });
    return { dir, git };
  };

  const refuses = async (dir: string) => {
    const before = tree(dir);
    const client = judgeClient();
    const result = await score(
      [RUN, "--results-dir", join(dir, "results")],
      client.runClient,
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain("git");
    expect(client.calls).toEqual([]);
    expect(tree(dir)).toEqual(before);
  };

  test("is refused for the run's folder", async () => {
    const { dir } = repository("");
    writeRun(join(dir, "results"));
    await refuses(dir);
  });

  for (const file of ["scores.json", "judge-check.json"])
    test(`is refused for a tracked ${file} in an ignored folder`, async () => {
      const { dir, git } = repository("results/\n");
      writeRun(join(dir, "results"));
      writeFileSync(join(dir, "results", RUN, file), "{}\n");
      git("add", "--force", `results/${RUN}/${file}`);
      await refuses(dir);
    });

  test("is refused for a judge cache with a tracked file, even deleted", async () => {
    const { dir, git } = repository("results/\n");
    writeRun(join(dir, "results"));
    const entry = join(dir, "results/judge-cache/entry.json");
    writeFiles(dir, { "results/judge-cache/entry.json": "{}\n" });
    git("add", "--force", "results/judge-cache/entry.json");
    rmSync(entry);
    await refuses(dir);
  });

  test("is refused for a judge cache that leads into the repository", async () => {
    const { dir } = repository("results/\n");
    writeRun(join(dir, "results"));
    mkdirSync(join(dir, "src"));
    symlinkSync(join(dir, "src"), join(dir, "results/judge-cache"));
    await refuses(dir);
  });
});
