/**
 * One unit end to end: real git on the fixture repository, real files, and a
 * recorded double in place of the model client. Nothing here calls a model.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  ClientCommand,
  ClientResult,
  ClientRunner,
} from "./client-command.ts";
import { readCredential } from "./credential.ts";
import { buildFixture, FIXTURE_REPO_URL } from "./fixture.ts";
import type { Case } from "./format.ts";
import { pluginVersion } from "./plugin-copy.ts";
import { promptVersion } from "./prompt-version.ts";
import { RecordExistsError, type UnitRecord } from "./record.ts";
import { loadReviewers, type Reviewer } from "./reviewers.ts";
import { runUnit, type UnitOptions } from "./run-unit.ts";
import { loadSet } from "./set-loader.ts";
import { tempDir } from "./test-plugin.ts";

const RESPONSE = readFileSync(
  join(import.meta.dir, "fixtures/launch-response.jsonl"),
  "utf8",
);
// Holds characters that JSON escapes.
const SECRET = 'made/up"token\\0123456789';

const scratch = realpathSync(tempDir());
const parentDir = join(scratch, "units");
const fixtureRepo = join(scratch, "repo");
const overrides = JSON.stringify({ [FIXTURE_REPO_URL]: fixtureRepo });
let reviewer: Reviewer;
let otherReviewer: Reviewer;
let resultsDir: string;
let count = 0;

beforeAll(() => {
  mkdirSync(parentDir);
  buildFixture(fixtureRepo);
  const loaded = loadReviewers({ localFile: join(scratch, "none.json") });
  if (!loaded.ok) throw new Error("the committed reviewers do not load");
  const byId = (id: string) =>
    loaded.reviewers.find((r) => r.id === id) as Reviewer;
  reviewer = byId("baseline");
  otherReviewer = byId("code-reviewer");
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => {
  resultsDir = join(scratch, `results-${count++}`);
});

const fixture = loadSet("fixture");
if (!fixture.ok) throw new Error("the fixture set does not load");
const { set, cases } = fixture;
const caseOf = (id: string) => cases.find((c) => c.id === id) as Case;

/** The recorded response with its result event changed. */
function response(change: Record<string, unknown> = {}): string {
  const lines = RESPONSE.trim().split("\n");
  const result = { ...JSON.parse(lines.pop() as string), ...change };
  return [...lines, JSON.stringify(result)].join("\n");
}
const ended = (over: Partial<ClientResult> = {}): ClientResult => ({
  exitCode: 0,
  stdout: response(),
  stderr: "",
  timedOut: false,
  ...over,
});
const malformed = () => ended({ stdout: response({ result: "no review" }) });

/** Answers in turn, and keeps each command it was given. */
function double(...results: (ClientResult | Error)[]) {
  const commands: ClientCommand[] = [];
  const runClient: ClientRunner = async (command) => {
    commands.push(command);
    const result = results[commands.length - 1];
    if (!result) throw new Error("the double has no more answers");
    if (result instanceof Error) throw result;
    return result;
  };
  return { commands, runClient };
}

/** A clock that moves only while the client runs, by the next of the times. */
function timed(runClient: ClientRunner, ...times: number[]) {
  let clock = 1_000;
  const timedClient: ClientRunner = async (command) => {
    clock += times.shift() as number;
    return runClient(command);
  };
  return { now: () => clock, runClient: timedClient };
}

const options = (over: Partial<UnitOptions> = {}): UnitOptions => ({
  runId: "run-1",
  set,
  testCase: caseOf("case-001"),
  reviewer,
  model: "sonnet",
  repetition: 1,
  resultsDir,
  credential: readCredential({ SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN: SECRET }),
  claudePath: "/opt/tools/claude",
  clientVersion: "9.9.9",
  searchPath: "/usr/bin:/bin",
  timeoutMs: 1_234,
  maxBudgetUsd: 5,
  parentDir,
  overrides,
  ...over,
});

async function unit(over: Partial<UnitOptions>) {
  const { path, record } = await runUnit(options(over));
  const text = readFileSync(path, "utf8");
  expect(JSON.parse(text)).toEqual(record);
  expect(readdirSync(parentDir)).toEqual([]);
  return { path, record: record as UnitRecord, text };
}

describe("runUnit", () => {
  test("writes one record with every field of the unit", async () => {
    const { commands, runClient } = double(ended());
    const { record } = await unit({
      ...timed(runClient, 1_500),
      promptLabel: "first draft",
    });
    expect(commands).toHaveLength(1);
    const { attempts, wallTimeMs, rawResponse, ...rest } = record;
    expect(rest).toEqual({
      runId: "run-1",
      setId: "fixture",
      setHash: set.contentHash,
      caseId: "case-001",
      reviewerId: "baseline",
      model: "sonnet",
      repetition: 1,
      status: "ok",
      reportedModel: "claude-example-0",
      promptVersion: promptVersion(reviewer.pluginDir, reviewer.agent),
      promptLabel: "first draft",
      usage: {
        inputTokens: 111,
        outputTokens: 222,
        cacheCreationInputTokens: 333,
        cacheReadInputTokens: 444,
      },
      costUsd: 1.25,
      spendComplete: true,
      versions: { harness: "0.1.0", plugin: "0.1.0", client: "9.9.9" },
      error: null,
    });
    expect(rawResponse).toBe(
      JSON.parse(response().split("\n").at(-1) as string).result,
    );
    expect(wallTimeMs).toBe(1_500);
    expect(attempts.map((a) => a.wallTimeMs)).toEqual([1_500]);
  });

  test("launches the reviewer, model and budget that it records", async () => {
    const flag = (argv: string[], name: string) => argv[argv.indexOf(name) + 1];
    // Two units that differ in each value, so that no fixed one can pass.
    for (const [over, type, budgets] of [
      [{}, "benchmark-baseline:reviewer", ["5", "3.75"]],
      [
        {
          reviewer: otherReviewer,
          model: "opus",
          repetition: 2,
          maxBudgetUsd: 7.5,
        },
        "shipwright:code-reviewer",
        ["7.5", "6.25"],
      ],
    ] as const) {
      const given = options(over);
      const { commands, runClient } = double(malformed(), ended());
      const { record } = await unit({ ...over, runClient });
      expect(commands).toHaveLength(2);
      expect(
        commands.map(({ argv }) => flag(argv, "--max-budget-usd")),
      ).toEqual([...budgets]);
      for (const { argv, cwd } of commands) {
        const root = dirname(cwd);
        expect(cwd).toBe(join(root, "checkout"));
        expect(argv[0]).toBe(given.claudePath);
        expect(flag(argv, "--agent")).toBe(type);
        expect(flag(argv, "--model")).toBe(given.model);
        // The copy, not the reviewer's own folder.
        expect(flag(argv, "--plugin-dir")).toBe(join(root, "plugin"));
        const added = argv.indexOf("--add-dir") + 1;
        expect(argv.slice(added, added + 2)).toEqual([
          join(root, "inputs"),
          join(root, "plugin"),
        ]);
      }
      expect(record).toMatchObject({
        reviewerId: given.reviewer.id,
        model: given.model,
        repetition: given.repetition,
        promptVersion: promptVersion(
          given.reviewer.pluginDir,
          given.reviewer.agent,
        ),
        versions: {
          harness: "0.1.0",
          plugin: pluginVersion(given.reviewer.pluginDir),
        },
      });
    }
  });

  test("starts a real process when no runner is injected", async () => {
    const claudePath = join(scratch, "stand-in-client");
    const recorded = join(import.meta.dir, "fixtures/launch-response.jsonl");
    writeFileSync(claudePath, `#!/bin/sh\nexec cat '${recorded}'\n`, {
      mode: 0o755,
    });
    const { record } = await unit({ claudePath, timeoutMs: 10_000 });
    expect(record.status).toBe("ok");
    // The default clock: starting a process takes some time.
    expect(record.wallTimeMs).toBeGreaterThan(0);
  });

  test("launches in new folders that hold the inputs and the plugin", async () => {
    const seen: string[] = [];
    const runClient: ClientRunner = async ({ argv, env, cwd, timeoutMs }) => {
      const root = dirname(cwd);
      expect(dirname(root)).toBe(parentDir);
      expect(timeoutMs).toBe(1_234);
      expect(readdirSync(root).sort()).toEqual([
        "checkout",
        "home",
        "inputs",
        "plugin",
        "tmp",
      ]);
      expect(env.HOME).toBe(join(root, "home"));
      expect(env.TMPDIR).toBe(join(root, "tmp"));
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(SECRET);
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(argv.join("\n")).not.toContain("made/up");
      expect(existsSync(join(root, "plugin/agents/reviewer.md"))).toBe(true);
      const prompt = argv[2] as string;
      for (const name of ["diffPath", "filesPath", "claudeMdPath"]) {
        const path = prompt.match(new RegExp(`^${name}: (.*)$`, "m"))?.[1];
        expect(dirname(path as string)).toBe(join(root, "inputs"));
        expect(existsSync(path as string)).toBe(true);
      }
      expect(readdirSync(env.HOME as string)).toEqual([]);
      expect(readdirSync(env.TMPDIR as string)).toEqual([]);
      // What this attempt leaves behind must not reach the next one.
      writeFileSync(join(env.HOME as string, "left"), "");
      writeFileSync(join(env.TMPDIR as string, "left"), "");
      seen.push(prompt);
      return malformed();
    };
    await unit({ runClient });
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toContain("Reminder");
    expect(seen[1]).toStartWith(`${seen[0]}\n\nReminder`);
  });

  for (const id of ["case-001", "case-003"])
    test(`tells the reviewer nothing of ${id} but its title and description`, async () => {
      const testCase = caseOf(id);
      const told: string[] = [];
      const runClient: ClientRunner = async ({ argv, env, cwd }) => {
        const root = dirname(cwd);
        const { CLAUDE_CODE_OAUTH_TOKEN: _token, ...shown } = env;
        told.push(...argv, ...Object.values(shown), cwd);
        for (const name of readdirSync(join(root, "inputs")))
          told.push(name, readFileSync(join(root, "inputs", name), "utf8"));
        told.push(...(readdirSync(root, { recursive: true }) as string[]));
        return malformed();
      };
      await unit({ testCase, runClient });
      const metadata = { title: testCase.title, description: "" };
      expect(told[2]).toStartWith(`PR metadata: ${JSON.stringify(metadata)}\n`);
      const text = told.join("\n");
      const { origin, provenance, labels = [], cleanReason } = testCase;
      for (const hidden of [
        testCase.id,
        "case-",
        set.id,
        origin.set,
        provenance.derivation,
        ...labels.flatMap((l) => [l.description, l.evidence.fixCommit]),
        ...(cleanReason ? [cleanReason] : []),
      ])
        expect(text).not.toContain(hidden);
      expect(text).not.toMatch(
        /\b(defect|clean|kind|labels|provenance|origin|bugId)\b/,
      );
    });

  test("retries malformed output once and counts what both attempts took", async () => {
    const { commands, runClient } = double(malformed(), ended());
    const { record } = await unit(timed(runClient, 1_500, 700));
    expect(commands).toHaveLength(2);
    expect(record.status).toBe("ok");
    expect(record.error).toBeNull();
    expect(record.costUsd).toBe(2.5);
    expect(record.usage?.outputTokens).toBe(444);
    expect(record.attempts.map((a) => a.status)).toEqual(["failed", "ok"]);
    expect(record.attempts.map((a) => a.wallTimeMs)).toEqual([1_500, 700]);
    expect(record.wallTimeMs).toBe(2_200);
  });

  test("records a unit whose output is malformed twice as failed", async () => {
    const { commands, runClient } = double(malformed(), malformed(), ended());
    const { record } = await unit({ runClient });
    expect(commands).toHaveLength(2);
    expect(record.status).toBe("failed");
    expect(record.rawResponse).toBe("no review");
    expect(record.error).toContain("not valid review contract output");
    expect(record.costUsd).toBe(2.5);
    expect(record.spendComplete).toBe(true);
  });

  test("does not take JSON that breaks the contract for an answer", async () => {
    const wrong = ended({ stdout: response({ result: '{"findings":[]}' }) });
    const { record } = await unit({
      runClient: double(wrong, wrong).runClient,
    });
    expect(record.status).toBe("failed");
    expect(record.error).toContain("recommendation");
  });

  test("records a crash, and keeps what the other attempt reported", async () => {
    const crash = ended({ exitCode: 1, stdout: "", stderr: "went wrong" });
    const { record } = await unit({
      runClient: double(malformed(), crash).runClient,
    });
    expect(record).toMatchObject({
      status: "failed",
      rawResponse: null,
      reportedModel: "claude-example-0",
      costUsd: 1.25,
      spendComplete: false,
    });
    expect(record.error).toContain("exit code 1");
    expect(record.error).toContain("went wrong");
  });

  test("records a client that cannot be started and a stream cut short", async () => {
    const cut = ended({ stdout: response().split("\n")[0] });
    const { record } = await unit({
      runClient: double(new Error("no such file"), cut).runClient,
    });
    expect(record.attempts.map((a) => a.error)).toEqual([
      expect.stringContaining("no such file"),
      expect.stringContaining("incomplete event stream"),
    ]);
    expect(record).toMatchObject({
      status: "failed",
      usage: null,
      costUsd: null,
      spendComplete: false,
    });
  });

  test("records a timeout and does not spend on a second attempt", async () => {
    const { commands, runClient } = double(
      ended({ exitCode: null, stdout: "", timedOut: true }),
    );
    const { record } = await unit({ runClient });
    expect(commands).toHaveLength(1);
    expect(record.status).toBe("failed");
    expect(record.error).toContain("timed out after 1234 ms");
  });

  test("records a budget stop with its spend, without a second attempt", async () => {
    const { commands, runClient } = double(
      ended({
        exitCode: 1,
        stdout: response({
          subtype: "error_max_budget_usd",
          is_error: true,
          result: undefined,
        }),
      }),
    );
    const { record } = await unit({ runClient });
    expect(commands).toHaveLength(1);
    expect(record).toMatchObject({ status: "failed", costUsd: 1.25 });
    expect(record.error).toContain("error_max_budget_usd");
  });

  test("makes no retry when the first attempt spent the unit's budget", async () => {
    // The recorded attempt cost 1.25.
    for (const maxBudgetUsd of [1.25, 1]) {
      const { commands, runClient } = double(malformed(), ended());
      const { record } = await unit({
        runClient,
        maxBudgetUsd,
        repetition: maxBudgetUsd === 1 ? 2 : 1,
      });
      expect(commands).toHaveLength(1);
      expect(record).toMatchObject({ status: "failed", costUsd: 1.25 });
    }
  });

  test("gives the retry the whole budget when no cost was reported", async () => {
    const crash = ended({ exitCode: 1, stdout: "" });
    const { commands, runClient } = double(crash, ended());
    await unit({ runClient });
    expect(
      commands.map(({ argv }) => argv[argv.indexOf("--max-budget-usd") + 1]),
    ).toEqual(["5", "5"]);
  });

  test("keeps the credential out of the record and the log", async () => {
    const quoted = JSON.stringify({ found: SECRET });
    const lines: string[] = [];
    const { text, record } = await unit({
      log: (line) => lines.push(line),
      runClient: double(
        ended({ stdout: response({ result: `${SECRET} ${quoted}` }) }),
        // Shortening this before redacting it would cut the first copy in two.
        ended({
          exitCode: 1,
          stdout: "",
          stderr: `${SECRET}${"x".repeat(450)} ${quoted}`,
        }),
      ).runClient,
    });
    expect(record.attempts[0]?.rawResponse).toBe(
      '[credential] {"found":"[credential]"}',
    );
    expect(lines).toHaveLength(1);
    for (const kept of [text, ...lines]) {
      expect(kept).not.toContain("0123456789");
      expect(kept).not.toContain("made/up");
    }
    expect(lines[0]).toBe("case-001 baseline sonnet 1: failed, attempts: 2");
  });

  test("keeps the credential out of the errors it throws", async () => {
    const error = await runUnit(
      options({
        runGit: async () => {
          throw new Error(`refused: ${JSON.stringify(SECRET)}`);
        },
      }),
    ).catch((e: unknown) => e);
    expect(Bun.inspect(error)).toContain("[credential]");
    expect(Bun.inspect(error)).not.toContain("0123456789");
    expect(readdirSync(parentDir)).toEqual([]);
  });

  test("makes no model call for a unit that has a record", async () => {
    const { path } = await unit({ runClient: double(ended()).runClient });
    const before = readFileSync(path);
    const { commands, runClient } = double(ended());
    await expect(runUnit(options({ runClient }))).rejects.toBeInstanceOf(
      RecordExistsError,
    );
    expect(commands).toHaveLength(0);
    expect(readFileSync(path)).toEqual(before);
  });

  test("never looks for a program in the checkout", async () => {
    await expect(runUnit(options({ claudePath: "claude" }))).rejects.toThrow(
      "absolute path",
    );
    const { commands, runClient } = double(ended());
    await unit({ runClient, searchPath: ".:/usr/bin::bin:/bin" });
    expect(commands[0]?.env.PATH).toBe("/usr/bin:/bin");
  });
});
