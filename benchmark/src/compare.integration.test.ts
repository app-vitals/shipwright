/**
 * benchmark:runs and benchmark:compare on two recorded runs of the fixture set:
 * records written by the test, scored by benchmark:score with a double in place
 * of the judge's model client. The runs differ in one reviewer's prompt version
 * and in what it answered.
 */
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ClientRunner } from "./client-command.ts";
import { compareCommand } from "./compare.ts";
import { buildFixture, FIXTURE_REPO_URL } from "./fixture.ts";
import { createRun, type Manifest } from "./manifest.ts";
import { type UnitRecord, writeRecord } from "./record.ts";
import { runsCommand } from "./runs.ts";
import { scoreCommand } from "./score.ts";
import { loadSet } from "./set-loader.ts";
import { tempDir } from "./test-plugin.ts";

// Each judged case prepares a real checkout.
setDefaultTimeout(60_000);

const FIRST = "20270101T120000Z-aaaa1111";
const SECOND = "20270102T120000Z-bbbb2222";

const scratch = realpathSync(tempDir());
const fixtureRepo = join(scratch, "repo");
const resultsDir = join(scratch, "results");
const fixture = loadSet("fixture");
if (!fixture.ok) throw new Error("the fixture set does not load");

const FINDINGS: Record<string, { file: string; line: number }> = {
  "case-001": { file: "src/price.ts", line: 8 },
  "case-002": { file: "src/inventory.ts", line: 2 },
};

function writeRun(
  runId: string,
  version: string,
  /** The repetitions in which code-reviewer catches each case. */
  caught: Record<string, number[]>,
) {
  const manifest: Manifest = {
    runId,
    set: {
      id: "fixture",
      hash: (fixture as { set: { contentHash: string } }).set.contentHash,
    },
    cases: (fixture as { cases: { id: string }[] }).cases.map((c) => c.id),
    reviewers: [
      {
        id: "baseline",
        type: "benchmark-baseline:reviewer",
        promptVersion: "sha256:same",
      },
      {
        id: "code-reviewer",
        type: "shipwright:code-reviewer",
        promptVersion: version,
      },
    ],
    models: ["sonnet"],
    repetitions: 3,
  };
  createRun(join(resultsDir, runId), manifest);
  for (const caseId of manifest.cases)
    for (const { id: reviewerId, promptVersion } of manifest.reviewers)
      for (const repetition of [1, 2, 3]) {
        const hit =
          reviewerId === "code-reviewer" &&
          caught[caseId]?.includes(repetition);
        const record: UnitRecord = {
          runId,
          caseId,
          reviewerId,
          model: "sonnet",
          repetition,
          setId: "fixture",
          setHash: manifest.set.hash,
          promptVersion,
          spendComplete: true,
          versions: { harness: "1", plugin: null, client: "9" },
          attempts: [],
          status: "ok",
          rawResponse: JSON.stringify({
            findings: hit
              ? [
                  {
                    ...FINDINGS[caseId],
                    title: "A defect",
                    severity: "critical",
                    confidence: 95,
                    description: "Made up.",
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
        };
        writeRecord(resultsDir, record);
      }
}

const judgeClient: ClientRunner = async () => ({
  exitCode: 0,
  stderr: "",
  timedOut: false,
  stdout: [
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
    .join("\n"),
});

beforeAll(async () => {
  buildFixture(fixtureRepo);
  writeRun(FIRST, "sha256:first", { "case-001": [1, 2, 3] });
  writeRun(SECOND, "sha256:second", { "case-002": [1, 2] });
  for (const runId of [FIRST, SECOND]) {
    const errors: string[] = [];
    const code = await scoreCommand([runId, "--results-dir", resultsDir], {
      env: {
        PATH: process.env.PATH ?? "",
        SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN: "made-up-token-0123456789",
      },
      reviewerFiles: { localFile: join(scratch, "no-local-reviewers.json") },
      claudePath: "/opt/tools/claude",
      runClient: judgeClient,
      overrides: JSON.stringify({ [FIXTURE_REPO_URL]: fixtureRepo }),
      parentDir: scratch,
      out: () => {},
      err: (line) => errors.push(line),
    });
    if (code !== 0) throw new Error(errors.join("\n"));
  }
}, 120_000);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function run(
  command: typeof compareCommand,
  args: string[],
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await command(args, {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const compare = (...args: string[]) =>
  run(compareCommand, [...args, "--results-dir", resultsDir]);

const snapshot = () =>
  (readdirSync(resultsDir, { recursive: true }) as string[])
    .sort()
    .map((name) => {
      const path = join(resultsDir, name);
      return [
        name,
        statSync(path).isFile() ? readFileSync(path, "utf8") : null,
      ];
    });

describe("benchmark:compare", () => {
  test("prints the change, the cases gained and lost and both versions", async () => {
    const before = snapshot();
    const result = await compare(FIRST, SECOND, "--private");
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const section = result.out.slice(
      result.out.indexOf("reviewer code-reviewer"),
    );
    expect(section).toContain("prompt version: sha256:first -> sha256:second");
    // Only the second run's repetitions vary.
    expect(section).toContain(
      "catch rate: 50.0% -> 33.3% (-16.7 points), within run-to-run noise\n",
    );
    expect(section).toContain("cases gained: case-002 (0 -> 2 of 3)\n");
    expect(section).toContain("cases lost: case-001 (3 -> 0 of 3)");
    // It writes nothing at all.
    expect(snapshot()).toEqual(before);
  });

  test("shows nothing of reviewers that are not publishable", async () => {
    const result = await compare(FIRST, SECOND);
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain("--private");
    expect(result.err).not.toContain("code-reviewer");
    expect(result.err).not.toContain("baseline");
  });

  test("exits non-zero and names what differs", async () => {
    const path = join(resultsDir, SECOND, "scores.json");
    const kept = readFileSync(path, "utf8");
    const scores = JSON.parse(kept);
    scores.judge.version = "2";
    writeFileSync(path, JSON.stringify(scores));
    const result = await compare(FIRST, SECOND, "--private");
    writeFileSync(path, kept);
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain("judge");
  });

  test("asks for a run to be scored, and refuses an unreadable score", async () => {
    const missing = await compare(FIRST, "no-such-run", "--private");
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("task benchmark:score -- no-such-run");
    const path = join(resultsDir, SECOND, "scores.json");
    const kept = readFileSync(path, "utf8");
    writeFileSync(path, "{}");
    const broken = await compare(FIRST, SECOND, "--private");
    writeFileSync(path, kept);
    expect(broken.code).toBe(1);
    expect(broken.err).toContain("score it again");
  });

  test("takes exactly two run ids", async () => {
    for (const args of [[FIRST], [FIRST, SECOND, FIRST], [FIRST, "../x"]]) {
      const result = await compare(...args);
      expect(result.code).toBe(2);
      expect(result.err).toContain("usage: task benchmark:compare");
    }
  });
});

describe("benchmark:runs", () => {
  test("lists each run's id, date, set, models and prompt versions", async () => {
    const result = await run(runsCommand, ["--results-dir", resultsDir]);
    expect(result.code).toBe(0);
    expect(result.out.split("\n")).toEqual([
      `${FIRST}  2027-01-01  set fixture  models sonnet`,
      "  baseline  sha256:same",
      "  code-reviewer  sha256:first",
      `${SECOND}  2027-01-02  set fixture  models sonnet`,
      "  baseline  sha256:same",
      "  code-reviewer  sha256:second",
    ]);
  });

  test("says when there are none", async () => {
    const empty = join(scratch, "nothing-here");
    const result = await run(runsCommand, ["--results-dir", empty]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("no runs");
  });

  test("refuses arguments it does not know", async () => {
    const result = await run(runsCommand, ["extra"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("usage: task benchmark:runs");
  });
});
