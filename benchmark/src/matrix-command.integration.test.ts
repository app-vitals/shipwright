/**
 * benchmark:plan, benchmark:run, benchmark:smoke and benchmark:check-reviewer
 * end to end on the fixture set: real git and files, and a recorded double in place of the model client.
 * Nothing here calls a model.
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
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { checkReviewerCommand } from "./check-reviewer.ts";
import type { ClientRunner } from "./client-command.ts";
import { buildFixture, FIXTURE_REPO_URL } from "./fixture.ts";
import type { Case } from "./format.ts";
import { planCommand } from "./plan.ts";
import type { UnitRecord } from "./record.ts";
import { runCommand } from "./run.ts";
import { loadSet, SETS_DIR } from "./set-loader.ts";
import { writeSet } from "./set-writer.ts";
import { smokeCommand } from "./smoke.ts";
import { tempDir, writeFiles, writePlugin } from "./test-plugin.ts";

// Each unit prepares a real checkout.
setDefaultTimeout(60_000);

const RECORDED = join(import.meta.dir, "fixtures/launch-response.jsonl");
const RESPONSE = readFileSync(RECORDED, "utf8");
const SECRET = "made-up-token-0123456789";
const PATH = process.env.PATH ?? "";

const scratch = realpathSync(tempDir());
const parentDir = join(scratch, "units");
const fixtureRepo = join(scratch, "repo");
const overrides = JSON.stringify({ [FIXTURE_REPO_URL]: fixtureRepo });
const reviewerFiles = { localFile: join(scratch, "no-local-reviewers.json") };
let resultsDir: string;
let count = 0;

beforeAll(() => {
  mkdirSync(parentDir);
  buildFixture(fixtureRepo);
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => {
  resultsDir = join(scratch, `results-${count++}`);
});

type Answer = string | undefined;
/**
 * A model client that answers every call with the recorded response, or with
 * the text `during` gives for it. An empty answer reports no spend and fails.
 */
function client(during?: (call: number) => Answer | Promise<Answer>) {
  const calls: string[][] = [];
  const runClient: ClientRunner = async ({ argv }) => {
    const ended = { exitCode: 0, stderr: "", timedOut: false };
    if (argv[1] === "--version") return { ...ended, stdout: "9.9.9\n" };
    calls.push(argv);
    const answer = await during?.(calls.length);
    return { ...ended, stdout: answer ?? RESPONSE };
  };
  return { calls, runClient };
}

interface Given {
  runClient?: ClientRunner;
  env?: Record<string, string>;
  reviewerFiles?: { file?: string; localFile?: string };
}

async function call(
  command: typeof runCommand,
  args: string[],
  given: Given = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await command(args, {
    env: { PATH, SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN: SECRET },
    reviewerFiles,
    claudePath: "/opt/tools/claude",
    overrides,
    parentDir,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...given,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const TWO_BY_TWO = [
  "fixture",
  "--reviewers",
  "code-reviewer,baseline",
  "--models",
  "sonnet,opus",
];
/** Four cases, one reviewer: four units. */
const SMALL = ["fixture", "--reviewers", "baseline", "--reps", "1"];
const run = (args: string[], given?: Given) =>
  call(runCommand, [...args, "--results-dir", resultsDir], given);

const runIds = () => (existsSync(resultsDir) ? readdirSync(resultsDir) : []);
const records = (runId: string) =>
  readdirSync(join(resultsDir, runId))
    .filter((name) => name !== "manifest.json" && name.endsWith(".json"))
    .sort();
const bytes = (runId: string) =>
  Object.fromEntries(
    readdirSync(join(resultsDir, runId)).map((name) => [
      name,
      readFileSync(join(resultsDir, runId, name), "utf8"),
    ]),
  );

/** The records of the only run there is. */
const parsed = (): UnitRecord[] => {
  const [runId] = runIds() as [string];
  return records(runId).map((name) => JSON.parse(bytes(runId)[name] as string));
};

const fixture = loadSet("fixture");
if (!fixture.ok) throw new Error("the fixture set does not load");

describe("benchmark:plan", () => {
  test("prints the matrix, 12 units per case, and calls no model", async () => {
    const { calls, runClient } = client();
    const { code, out, err } = await call(
      planCommand,
      [...TWO_BY_TWO, "--reps", "3"],
      // Neither a credential nor a client is needed.
      { env: { PATH: "" }, runClient },
    );
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(out).toContain(`set: fixture (${fixture.set.contentHash})`);
    expect(out).toContain("cases: 4: case-001, case-002, case-003, case-004");
    expect(out).toContain("reviewers: 2: code-reviewer, baseline");
    expect(out).toContain("models: 2: sonnet, opus");
    expect(out).toContain("repetitions: 3");
    expect(out).toContain("units per case: 12");
    expect(out).toContain("units: 48");
  });

  test("defaults to every reviewer, sonnet and three repetitions", async () => {
    const { out } = await call(planCommand, ["fixture"]);
    expect(out).toContain("reviewers: 2: code-reviewer, baseline");
    expect(out).toContain("models: 1: sonnet");
    expect(out).toContain("units: 24");
  });

  test("shows the pilot's sample, and says when above the limit", async () => {
    const pilot = await call(planCommand, [...TWO_BY_TWO, "--pilot"]);
    expect(pilot.out).toContain("units: 4");
    const over = await call(planCommand, ["fixture", "--max-units", "5"]);
    expect(over.code).toBe(0);
    expect(over.out).toContain("above the limit of 5");
    expect(over.out).toContain("--max-units");
  });

  test("lists a reviewer added by a local plugin entry", async () => {
    const dir = join(scratch, "own-reviewers");
    writePlugin(join(dir, "mine"), "made-up");
    writeFiles(dir, {
      "local.json": JSON.stringify({
        reviewers: [
          { id: "own", type: "made-up:checker", plugin: { path: "mine" } },
        ],
      }),
    });
    const { out } = await call(planCommand, ["fixture"], {
      reviewerFiles: { localFile: join(dir, "local.json") },
    });
    expect(out).toContain("reviewers: 3: code-reviewer, baseline, own");
  });

  test("fails with the reviewer's id when its subagent type does not load", async () => {
    const dir = join(scratch, "broken-reviewers");
    writePlugin(join(dir, "mine"), "made-up");
    writeFiles(dir, {
      "local.json": JSON.stringify({
        reviewers: [
          { id: "broken", type: "made-up:absent", plugin: { path: "mine" } },
        ],
      }),
    });
    const given = { reviewerFiles: { localFile: join(dir, "local.json") } };
    const planned = await call(planCommand, ["fixture"], given);
    expect(planned.code).toBe(1);
    expect(planned.err).toContain("reviewer broken");
    const { calls, runClient } = client();
    const ran = await run(["fixture"], { ...given, runClient });
    expect(ran.code).toBe(1);
    expect(calls).toEqual([]);
    expect(runIds()).toEqual([]);
  });

  test("reads the set from --sets-dir", async () => {
    const sets = join(scratch, "other-sets");
    writeSet(
      join(sets, "fixture"),
      fixture.set,
      fixture.cases.slice(0, 2) as Case[],
    );
    const { out } = await call(planCommand, ["fixture", "--sets-dir", sets]);
    expect(out).toContain("cases: 2: case-001, case-002");
  });

  test("refuses bad options, unknown names and a set that is not there", async () => {
    for (const args of [
      [],
      ["fixture", "extra"],
      ["fixture", "--reps", "0"],
      ["fixture", "--models", "a,a"],
      ["fixture", "--models", "no/such"],
      ["fixture", "--models", ""],
      ["fixture", "--max-units", "many"],
      ["fixture", "--max-budget-usd", "0"],
      ["fixture", "--resume", "../up"],
      ["fixture", "--unknown"],
    ])
      expect((await call(planCommand, args)).code).toBe(2);
    const reviewer = await call(planCommand, [
      "fixture",
      "--reviewers",
      "nobody",
    ]);
    expect(reviewer.code).toBe(1);
    expect(reviewer.err).toContain("no reviewer nobody");
    expect((await call(planCommand, ["absent"])).err).toContain("no such set");
  });
});

describe("benchmark:run", () => {
  test("refuses a matrix above the unit limit before any model call", async () => {
    const { calls, runClient } = client();
    const { code, err } = await run([...SMALL, "--max-units", "3"], {
      runClient,
    });
    expect(code).toBe(1);
    expect(err).toContain("above the limit of 3");
    expect(err).toContain("--max-units");
    expect(calls).toEqual([]);
    expect(runIds()).toEqual([]);
  });

  test("refuses more than 100 units when no limit is given", async () => {
    const { calls, runClient } = client();
    // Four cases, two reviewers, thirteen repetitions.
    const { code, err } = await run(["fixture", "--reps", "13"], { runClient });
    expect(code).toBe(1);
    expect(err).toContain("has 104 units, above the limit of 100");
    expect(calls).toEqual([]);
    expect(runIds()).toEqual([]);
  });

  test("writes one record per unit with what was run and spent", async () => {
    const { calls, runClient } = client();
    const { code, out, err } = await run([...TWO_BY_TWO, "--reps", "1"], {
      runClient,
    });
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(calls).toHaveLength(16);
    const [runId] = runIds() as [string];
    expect(out).toContain(`run ${runId}`);
    expect(records(runId)).toHaveLength(16);
    for (const name of records(runId)) {
      const record = JSON.parse(bytes(runId)[name] as string);
      expect(record).toMatchObject({
        runId,
        setHash: fixture.set.contentHash,
        reportedModel: "claude-example-0",
        usage: { inputTokens: 111, outputTokens: 222 },
        costUsd: 1.25,
        versions: { client: "9.9.9" },
      });
    }
    expect(JSON.stringify(bytes(runId)) + out).not.toContain(SECRET);
  });

  test("gives each unit the budget cap asked for", async () => {
    const { calls, runClient } = client();
    await run([...SMALL, "--max-budget-usd", "0.75"], { runClient });
    for (const argv of calls)
      expect(argv[argv.indexOf("--max-budget-usd") + 1]).toBe("0.75");
    expect(calls).toHaveLength(4);
  });

  test("caps each unit at 2 dollars when no budget is given", async () => {
    const { calls, runClient } = client();
    await run(SMALL, { runClient });
    expect(
      calls.map((argv) => argv[argv.indexOf("--max-budget-usd") + 1]),
    ).toEqual(["2", "2", "2", "2"]);
  });

  test("counts a unit that fails both attempts, carries on and exits zero", async () => {
    const { calls, runClient } = client((n) => (n <= 2 ? "" : undefined));
    const { code, out, err } = await run(SMALL, { runClient });
    expect(err).toBe("");
    expect(code).toBe(0);
    // Two attempts at the first unit, then one at each of the other three.
    expect(calls).toHaveLength(5);
    expect(out).toContain("written 4, skipped 0, not run 0, failed 1");
    expect(parsed().map((r) => r.status)).toEqual(["failed", "ok", "ok", "ok"]);
  });

  test("writes a second run under a new id and leaves the first as it was", async () => {
    await run(SMALL, { runClient: client().runClient });
    const [first] = runIds() as [string];
    const before = bytes(first);
    await run(SMALL, { runClient: client().runClient });
    expect(runIds()).toHaveLength(2);
    expect(bytes(first)).toEqual(before);
  });

  test("resumes a named run with only the missing units", async () => {
    await run(SMALL, { runClient: client().runClient });
    const [runId] = runIds() as [string];
    const [gone] = records(runId) as [string];
    rmSync(join(resultsDir, runId, gone));
    const { calls, runClient } = client();
    const { code, out } = await run([...SMALL, "--resume", runId], {
      runClient,
    });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(records(runId)).toHaveLength(4);
    expect(out).toContain("written 1, skipped 3");
    expect(runIds()).toEqual([runId]);
  });

  test("refuses to resume with another set, matrix or reviewer definition", async () => {
    const dir = join(scratch, "edited");
    writePlugin(join(dir, "mine"), "made-up");
    writeFiles(dir, {
      "local.json": JSON.stringify({
        reviewers: [
          { id: "own", type: "made-up:checker", plugin: { path: "mine" } },
        ],
      }),
    });
    const given = { reviewerFiles: { localFile: join(dir, "local.json") } };
    const base = ["fixture", "--reviewers", "own", "--reps", "1"];
    await run(base, { ...given, runClient: client().runClient });
    const [runId] = runIds() as [string];
    const before = bytes(runId);

    const sets = join(scratch, "changed-sets");
    cpSync(join(SETS_DIR, "fixture"), join(sets, "fixture"), {
      recursive: true,
    });
    const [head, ...rest] = fixture.cases as [Case, ...Case[]];
    writeSet(join(sets, "fixture"), fixture.set, [
      { ...head, headDate: "2025-01-01T00:00:00Z" },
      ...rest,
    ]);

    const refused = async (args: string[], what: string) => {
      const { calls, runClient } = client();
      const result = await run([...args, "--resume", runId], {
        ...given,
        runClient,
      });
      expect(result.code).toBe(1);
      expect(result.err).toContain(`differs in: ${what}`);
      expect(calls).toEqual([]);
      expect(bytes(runId)).toEqual(before);
    };
    await refused([...base, "--sets-dir", sets], "set");
    await refused([...base, "--models", "opus"], "models");
    await refused([...base, "--reps", "2"], "repetitions");
    await refused([...base, "--pilot"], "cases");
    await refused(["fixture", "--reps", "1"], "reviewers");
    writeFileSync(join(dir, "mine/agents/checker.md"), "Check it again.\n");
    await refused(base, "reviewers");
  });

  test("refuses to resume a run that is not there", async () => {
    const { code, err } = await run([...SMALL, "--resume", "nothing"]);
    expect(code).toBe(1);
    expect(err).toContain("no run nothing");
    expect(runIds()).toEqual([]);
  });

  test("counts a unit another process wrote as skipped", async () => {
    await run(SMALL, { runClient: client().runClient });
    const [runId] = runIds() as [string];
    for (const name of records(runId)) rmSync(join(resultsDir, runId, name));
    // Both find the units missing; each unit is written by one of them.
    const both = await Promise.all(
      [1, 2].map(() =>
        run([...SMALL, "--resume", runId], { runClient: client().runClient }),
      ),
    );
    expect(records(runId)).toHaveLength(4);
    expect(both.map((r) => r.code)).toEqual([0, 0]);
    const sum = (what: string) =>
      both
        .map((r) => Number(r.out.match(new RegExp(`${what} (\\d+)`))?.[1]))
        .reduce((a, b) => a + b);
    expect(sum("written")).toBe(4);
    expect(sum("skipped")).toBe(4);
  });

  test("reports a case that cannot be prepared, carries on and exits non-zero", async () => {
    const sets = join(scratch, "bad-sets");
    const [first, second] = fixture.cases as [Case, Case];
    writeSet(join(sets, "fixture"), fixture.set, [
      { ...first, head: { commit: "0".repeat(40) } },
      second,
    ]);
    const { calls, runClient } = client();
    const { code, out, err } = await run([...SMALL, "--sets-dir", sets], {
      runClient,
    });
    expect(code).toBe(1);
    expect(err).toContain("case-001 baseline sonnet 1: ");
    expect(out).toContain("written 1, skipped 0, not run 1");
    expect(calls).toHaveLength(1);
    expect(records(runIds()[0] as string)).toHaveLength(1);
  });

  test("stops when a unit that called the model cannot be recorded", async () => {
    // The run folder turns into a file while the first unit is being reviewed.
    const { calls, runClient } = client(() => {
      for (const runId of runIds()) {
        rmSync(join(resultsDir, runId), { recursive: true });
        writeFiles(resultsDir, { [runId]: "" });
      }
    });
    const { code, out, err } = await run(SMALL, { runClient });
    expect(code).toBe(1);
    expect(calls).toHaveLength(1);
    expect(err).toContain("stopping");
    expect(out).toContain("written 0, skipped 0, not run 4");
  });

  test("measures a pilot's tokens, cost and time per unit", async () => {
    const { calls, runClient } = client();
    const { code, out } = await run([...TWO_BY_TWO, "--pilot"], { runClient });
    expect(code).toBe(0);
    expect(calls).toHaveLength(4);
    expect(out).toContain("case-001 baseline opus 1: in 111, out 222, ");
    expect(out).toContain("cache write 333, cache read 444, $1.2500, ");
    expect(out).toContain("mean of 4 unit(s): in 111, out 222, ");
    expect(out).toContain("full matrix of 48 units: about $60.00");
    expect(records(runIds()[0] as string)).toHaveLength(4);
  });

  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const meanTime = (of: UnitRecord[]) =>
    of.reduce((total, r) => total + r.wallTimeMs, 0) / of.length;
  const line = (out: string, start: string) =>
    out.split("\n").find((l) => l.startsWith(start));

  test("prices a pilot's time from the units' recorded times", async () => {
    // Unequal, and long enough to show in tenths of a second.
    const { runClient } = client(async (n) => {
      await Bun.sleep(n * 200);
      return undefined;
    });
    const { out } = await run([...TWO_BY_TWO, "--pilot"], { runClient });
    const units = parsed();
    expect(units).toHaveLength(4);
    for (const r of units)
      expect(
        line(out, `${r.caseId} ${r.reviewerId} ${r.model} ${r.repetition}: in`),
      ).toEndWith(`, $1.2500, ${seconds(r.wallTimeMs)}`);
    const time = meanTime(units);
    expect(line(out, "mean of 4 unit(s): ")).toEndWith(
      `, $1.2500, ${seconds(time)}`,
    );
    expect(out).toContain(
      `full matrix of 48 units: about $60.00 and ${seconds(time * 48)} of model time`,
    );
  });

  test("leaves a pilot unit that reported no cost out of the price", async () => {
    // The first unit fails both attempts, slowly; the second unit's first
    // attempt reports nothing and its retry succeeds.
    const { runClient } = client(async (n) => {
      await Bun.sleep(n <= 2 ? 600 : 100);
      return n <= 3 ? "" : undefined;
    });
    const { code, out } = await run([...TWO_BY_TWO, "--pilot"], { runClient });
    expect(code).toBe(0);
    const units = parsed();
    const priced = units.filter((r) => r.costUsd !== null);
    const [unpriced] = units.filter((r) => r.costUsd === null) as [UnitRecord];
    expect(priced).toHaveLength(3);
    expect(out).toContain(
      `case-001 code-reviewer sonnet 1: no tokens or cost reported (at least), ${seconds(unpriced.wallTimeMs)}`,
    );
    expect(
      out.split("\n").filter((l) => l.includes("$1.2500 (at least), ")),
    ).toHaveLength(1);
    const time = meanTime(priced);
    expect(line(out, "mean of 3 unit(s): in 111, out 222, ")).toEndWith(
      `, $1.2500, ${seconds(time)}`,
    );
    expect(out).toContain(
      `full matrix of 48 units: about $60.00 and ${seconds(time * 48)} of model time`,
    );
  });

  test("says so when no pilot unit reported its spend", async () => {
    const { runClient } = client(() => "");
    const { code, out } = await run([...SMALL, "--pilot"], { runClient });
    expect(code).toBe(0);
    expect(out).toContain("no unit reported its spend");
    expect(out).not.toContain("full matrix");
  });

  test("holds a pilot to the unit limit by its own size", async () => {
    const args = [...TWO_BY_TWO, "--pilot"];
    const under = await run([...args, "--max-units", "4"], {
      runClient: client().runClient,
    });
    expect(under.code).toBe(0);
    const over = await run([...args, "--max-units", "3"]);
    expect(over.code).toBe(1);
  });

  test("needs a credential and a model client, and writes nothing without", async () => {
    const bare = await run(SMALL, { env: { PATH } });
    expect(bare.code).toBe(1);
    expect(bare.err).toContain("SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN");
    const out: string[] = [];
    const code = await runCommand([...SMALL, "--results-dir", resultsDir], {
      env: { PATH: "", ANTHROPIC_API_KEY: SECRET },
      reviewerFiles,
      err: (line) => out.push(line),
    });
    expect(code).toBe(1);
    expect(out.join()).toContain("claude");
    expect(runIds()).toEqual([]);
  });

  test("refuses a results folder git does not ignore, and writes nothing", async () => {
    const dir = join(import.meta.dir, `../probe-results-${process.pid}`);
    try {
      const { calls, runClient } = client();
      const { code, err } = await call(
        runCommand,
        [...SMALL, "--results-dir", dir],
        { runClient },
      );
      expect(code).toBe(1);
      expect(err).toContain("git does not ignore");
      expect(calls).toEqual([]);
      expect(existsSync(dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("finishes a run that was killed midway", async () => {
    // A stand-in client, so that a real process can be killed: it answers two
    // units and then hangs until the third is killed with it.
    const bin = join(scratch, "bin");
    const tally = join(bin, "calls");
    const pid = join(bin, "pid");
    const hang = join(bin, "hang");
    writeFiles(bin, {
      claude: `#!/bin/sh
[ "$1" = --version ] && { echo 9.9.9; exit 0; }
echo x >> '${tally}'
if [ -e '${hang}' ] && [ "$(wc -l < '${tally}')" -gt 2 ]; then
  echo $$ > '${pid}'
  exec sleep 60
fi
exec cat '${RECORDED}'
`,
    });
    chmodSync(join(bin, "claude"), 0o755);
    const spawn = (args: string[]) =>
      Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "run.ts"),
          ...SMALL,
          ...["--results-dir", resultsDir],
          ...args,
        ],
        {
          env: {
            PATH: `${bin}:${PATH}`,
            TMPDIR: parentDir,
            SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN: SECRET,
            SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES: overrides,
          },
          stdout: "ignore",
          stderr: "ignore",
        },
      );
    writeFileSync(hang, "");
    const killed = spawn([]);
    let ended = false;
    void killed.exited.then(() => {
      ended = true;
    });
    while (!existsSync(pid) || readFileSync(pid, "utf8") === "") {
      expect(ended).toBe(false);
      await Bun.sleep(20);
    }
    killed.kill("SIGKILL");
    await killed.exited;
    process.kill(Number(readFileSync(pid, "utf8")), "SIGKILL");
    const [runId] = runIds() as [string];
    expect(records(runId)).toHaveLength(2);
    const before = bytes(runId);

    rmSync(hang);
    expect(await spawn(["--resume", runId]).exited).toBe(0);
    expect(records(runId)).toHaveLength(4);
    expect(bytes(runId)).toMatchObject(before);
    // Two before the kill, the one that was killed, and the two missing units.
    expect(readFileSync(tally, "utf8").trim().split("\n")).toHaveLength(5);
  });
});

describe("benchmark:smoke", () => {
  const smoke = async (given: Given) =>
    call(smokeCommand, ["--results-dir", resultsDir], given);

  test("runs one fixture case with the built-in reviewer and prints its record", async () => {
    const { calls, runClient } = client();
    const { code, out, err } = await smoke({ runClient });
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    const [runId] = runIds() as [string];
    const [name] = records(runId) as [string];
    const text = bytes(runId)[name] as string;
    expect(JSON.parse(text)).toMatchObject({
      caseId: "case-001",
      reviewerId: "code-reviewer",
      status: "ok",
    });
    expect(out).toContain(text.trim());
  });

  test("exits non-zero with a clear message without a credential", async () => {
    const { calls, runClient } = client();
    const { code, err } = await smoke({ env: { PATH }, runClient });
    expect(code).toBe(1);
    expect(err).toContain("no model credential");
    expect(calls).toEqual([]);
    expect(runIds()).toEqual([]);
  });

  test("exits non-zero when the unit fails", async () => {
    const runClient: ClientRunner = async ({ argv }) => ({
      exitCode: argv[1] === "--version" ? 0 : 1,
      stdout: argv[1] === "--version" ? "9.9.9" : "",
      stderr: "",
      timedOut: false,
    });
    expect((await smoke({ runClient })).code).toBe(1);
  });
});

/** The recorded response, its answer replaced. */
const answering = (contract: unknown) =>
  RESPONSE.split("\n")
    .map((line) => {
      if (!line.includes('"type":"result"')) return line;
      const result = `\`\`\`json\n${JSON.stringify(contract)}\n\`\`\``;
      return JSON.stringify({ ...JSON.parse(line), result });
    })
    .join("\n");

describe("benchmark:check-reviewer", () => {
  const check = (args: string[], given?: Given) =>
    call(checkReviewerCommand, args, given);
  const finding = {
    title: "Made-up finding",
    line: 7,
    severity: "important",
    confidence: 80,
    description: "Made-up description.",
  };
  const repositoryResults = join(import.meta.dir, "../results");
  const inRepository = () =>
    existsSync(repositoryResults) ? readdirSync(repositoryResults).sort() : [];

  test.each(["code-reviewer", "baseline"])(
    "passes %s on the recorded response, one call and nothing kept",
    async (id) => {
      const before = inRepository();
      // An earlier test may have left a unit's folder behind.
      const units = readdirSync(parentDir);
      const { calls, runClient } = client();
      const { code, out, err } = await check([id], { runClient });
      expect(err).toBe("");
      expect(out).toBe(`${id}: meets the review contract`);
      expect(code).toBe(0);
      expect(calls).toHaveLength(1);
      expect(inRepository()).toEqual(before);
      expect(readdirSync(parentDir)).toEqual(units);
    },
  );

  test.each([
    ["findings", { recommendation: "COMMENT" }],
    ["findings[0].file", { findings: [finding], recommendation: "COMMENT" }],
  ])("fails naming %s when it is missing", async (field, contract) => {
    const { runClient } = client(() => answering(contract));
    const { code, out } = await check(["baseline"], { runClient });
    expect(code).toBe(1);
    expect(out).toContain("baseline: does not meet the review contract");
    expect(out).toContain(`  ${field}: is required`);
  });

  test("checks a reviewer of the local file, with the model asked for", async () => {
    const plugin = join(scratch, "own-plugin");
    writePlugin(plugin, "own");
    const localFile = join(scratch, "own-reviewers.json");
    writeFiles(scratch, {
      "own-reviewers.json": JSON.stringify({
        reviewers: [
          { id: "mine", type: "own:checker", plugin: { path: "own-plugin" } },
        ],
      }),
    });
    const { calls, runClient } = client();
    const { code, out } = await check(["mine", "--models", "opus"], {
      runClient,
      reviewerFiles: { localFile },
    });
    expect(out).toBe("mine: meets the review contract");
    expect(code).toBe(0);
    expect(calls[0]).toContain("own:checker");
    expect(calls[0]).toContain("opus");
  });

  test("tells a launch failure from a contract failure, redacted", async () => {
    const runClient: ClientRunner = async ({ argv }) =>
      argv[1] === "--version"
        ? { exitCode: 0, stdout: "9.9.9\n", stderr: "", timedOut: false }
        : {
            exitCode: 1,
            stdout: "",
            stderr: `refused ${SECRET}`,
            timedOut: false,
          };
    const { code, out, err } = await check(["baseline"], { runClient });
    expect(code).toBe(1);
    expect(out).toContain("the contract was not checked");
    expect(out).toContain("[credential]");
    expect(out + err).not.toContain(SECRET);
    expect(out).not.toContain("does not meet");
  });

  test("redacts a credential an answer echoes", async () => {
    const { runClient } = client(() =>
      answering({ findings: [], recommendation: SECRET }),
    );
    const { code, out, err } = await check(["baseline"], { runClient });
    expect(code).toBe(1);
    expect(out).toContain("  recommendation: must be one of");
    expect(out + err).not.toContain(SECRET);
  });

  test.each([
    [["nobody"], {}, "there is no reviewer nobody"],
    [["baseline"], { env: { PATH } }, "no model credential"],
  ])("%p exits 1 without a call: %p", async (args, given, message) => {
    const { calls, runClient } = client();
    const { code, err } = await check(args, { runClient, ...given });
    expect(code).toBe(1);
    expect(err).toContain(message);
    expect(err).toContain("the contract was not checked");
    expect(calls).toEqual([]);
  });

  test.each([
    [[]],
    [["baseline", "code-reviewer"]],
    [["a,b"]],
    [["baseline", "--models", "sonnet,opus"]],
    [["baseline", "--results-dir", "/tmp/x"]],
  ])("%p is a usage error", async (args) => {
    const { calls, runClient } = client();
    const { code, err } = await check(args, { runClient });
    expect(code).toBe(2);
    expect(err).toContain("usage: task benchmark:check-reviewer");
    expect(calls).toEqual([]);
  });
});
