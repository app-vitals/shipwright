/**
 * The import command with real git against a made-up research set in the
 * source's layout: what it writes, what it skips and why, and what the harness
 * then builds from the cases.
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
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareCheckout } from "./checkout.ts";
import type { Case } from "./format.ts";
import { type GitCommand, type GitRunner, spawnGit } from "./git-command.ts";
import { importCommand } from "./import.ts";
import { labelRanges, patchPaths } from "./import-cases.ts";
import { isJavaTestFile, JAVA_SOURCE_URL } from "./java-source.ts";
import { LOCAL_SETS_DIR, loadSet } from "./set-loader.ts";
import {
  buildJavaSource,
  FIX_MESSAGES,
  type JavaSource,
} from "./test-java-source.ts";

// Each import runs real git many times over.
setDefaultTimeout(30_000);

const scratch = mkdtempSync(join(tmpdir(), "benchmark-import-"));
const sets = join(scratch, "sets");
let source: JavaSource;

async function run(args: string[], runner: GitRunner = spawnGit) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await importCommand(
    [
      "--source",
      "java",
      "--source-commit",
      source.commit,
      "--sets-dir",
      sets,
      ...args,
    ],
    {
      overrides: source.overrides,
      run: runner,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    },
  );
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function load(id: string): Case[] {
  const set = loadSet(id, sets);
  if (!set.ok) throw new Error(JSON.stringify(set.violations));
  return set.cases;
}

const files = (id: string) =>
  Object.fromEntries(
    readdirSync(join(sets, id))
      .sort()
      .map((f) => [f, readFileSync(join(sets, id, f), "utf8")]),
  );

const bugs = (cases: Case[]) => cases.map((c) => c.origin.bugId).sort();

function git(dir: string, args: string[], stdin = "", index?: string) {
  const result = Bun.spawnSync(["git", "-C", dir, ...args], {
    env: {
      PATH: process.env.PATH,
      ...(index ? { GIT_INDEX_FILE: index } : {}),
    },
    stdin: new TextEncoder().encode(stdin),
  });
  if (result.exitCode !== 0)
    throw new Error(`git ${args[0]}: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

/** Every bug of the made-up set that passes the mechanical checks. */
const USABLE = ["Cli-1", "Cli-3", "Gson-1", "Gson-2", "Lang-1", "Lang-3"];
const commands: GitCommand[] = [];
let all: Awaited<ReturnType<typeof run>>;
let cases: Case[];

/** Asks for more than there is, so the whole queue is walked. */
// Seed 3 makes the removal-only bug a defect case.
const EVERYTHING = ["--seed", "3", "--defect", "9", "--clean", "9"];

beforeAll(async () => {
  source = buildJavaSource(scratch);
  all = await run(["--id", "all", ...EVERYTHING], (command) => {
    commands.push(command);
    return spawnGit(command);
  });
  cases = load("all");
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("import", () => {
  test("writes a valid proof-of-concept set of both kinds", () => {
    expect(all.err).toBe("");
    expect(all.code).toBe(0);
    const set = loadSet("all", sets);
    expect(set.ok && set.set).toMatchObject({
      purpose: "proof-of-concept",
      titles: "generated",
      sources: [{ name: "Defects4J", license: "MIT" }],
    });
    expect(set.ok && set.set.sources[0]?.citation).toBeTruthy();
    expect(cases.filter((c) => c.kind === "defect")).toHaveLength(3);
    expect(cases.filter((c) => c.kind === "clean")).toHaveLength(3);
  });

  test("uses no bug twice", () => {
    expect(bugs(cases)).toEqual(USABLE);
  });

  test("lists every skipped bug and project with its reason", () => {
    expect(all.out).toContain("Chart: its history is in Subversion");
    expect(all.out).toContain(
      "Gson-3: its title would contain the name of a case kind",
    );
    expect(all.out).toContain(
      "Cli-2: the fixed commit is not in the public repository",
    );
    expect(all.out).toContain("Cli-4: the fix changes no source file");
    expect(all.out).toContain(
      "Lang-4: the published patch does not apply cleanly",
    );
    expect(all.out).toContain("Lang-5: the patch changes a test file");
    expect(all.out).toContain(
      "Lang-6: the fix commit has no message to describe the defect",
    );
    expect(all.out).toContain("Cli-5: no changed line in the head to label");
    expect(all.out).toContain(
      "Gson-4: the diff changes a file the patch does not name",
    );
    expect(all.out).toContain("only 3 of 9 defect and 3 of 9 clean");
  });

  test("records links, never file contents, and neutral ids", () => {
    for (const c of cases) {
      expect(c.id).toBe(c.origin.bugId.toLowerCase().replace(/^/, "java-"));
      const patched = c.kind === "defect" ? c.head : c.base;
      expect(patched.patch).toEqual({
        repo: JAVA_SOURCE_URL,
        commit: source.commit,
        path: `framework/projects/${c.origin.bugId.replace("-", "/patches/")}.src.patch`,
        direction: "forward",
      });
      expect(patched.commit).toBe(source.fixed[c.origin.bugId] as string);
    }
    expect(JSON.stringify(files("all"))).not.toContain("int v1");
  });

  test("keeps the fix's wording out of titles and descriptions", () => {
    for (const c of cases) {
      const message = FIX_MESSAGES[c.origin.bugId as keyof typeof FIX_MESSAGES];
      expect(c.description).toBe("");
      expect(c.title).toMatch(/^Change \S+\.java$/);
      for (const word of message.split(/\W+/).filter((w) => w.length > 4))
        expect(c.title.toLowerCase()).not.toContain(` ${word.toLowerCase()} `);
      expect(c.title).not.toContain(message);
      if (c.kind === "defect") expect(c.labels?.[0]?.description).toBe(message);
    }
  });

  test("is byte-identical when run again", async () => {
    await run(["--id", "again", ...EVERYTHING]);
    const { "set.json": first, ...one } = files("all");
    const { "set.json": second, ...two } = files("again");
    expect(two).toEqual(one);
    expect(second).toBe((first as string).replace('"all"', '"again"'));
  });

  test("gives git a clean environment with no credentials", () => {
    expect(commands.length).toBeGreaterThan(0);
    for (const { env, argv } of commands) {
      expect(argv).toContain("credential.helper=");
      expect(env.HOME).not.toBe(process.env.HOME);
      expect(Object.keys(env).filter((k) => /TOKEN|KEY/.test(k))).toEqual([]);
    }
  });

  test("leaves out every bug a named set uses", async () => {
    await run(["--id", "first", "--defect", "1", "--clean", "1"]);
    const second = await run([
      "--id",
      "second",
      ...EVERYTHING,
      "--exclude-set",
      "first",
    ]);
    expect(second.code).toBe(0);
    const used = bugs(load("first"));
    expect(bugs(load("second"))).toEqual(
      USABLE.filter((b) => !used.includes(b)),
    );
    for (const bug of used)
      expect(second.out).toContain(`${bug}: already used by set first`);
  });

  test("refuses to leave out a set that is not valid", async () => {
    const result = await run(["--id", "third", "--exclude-set", "absent"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("no such set");
    expect(existsSync(join(sets, "third"))).toBe(false);
  });

  test("does not overwrite a set", async () => {
    const before = files("all");
    const result = await run(["--id", "all", "--defect", "1", "--clean", "0"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("already exists");
    expect(files("all")).toEqual(before);
  });

  test("fails without writing when the source cannot be fetched", async () => {
    const result = await run([
      "--id",
      "broken",
      "--source-commit",
      "f".repeat(40),
    ]);
    expect(result.code).toBe(1);
    expect(existsSync(join(sets, "broken"))).toBe(false);
  });

  test("ends the import when a project fetch fails unexpectedly", async () => {
    const problem = "fatal: Could not resolve host: github.com";
    let failed = 0;
    const result = await run(["--id", "offline", ...EVERYTHING], (command) => {
      const isProjectFetch =
        command.argv.includes("fetch") && /\/project-\w+$/.test(command.cwd);
      if (!isProjectFetch || failed > 0) return spawnGit(command);
      failed++;
      return Promise.resolve({
        exitCode: 128,
        stdout: new Uint8Array(),
        stderr: problem,
      });
    });
    expect(failed).toBe(1);
    expect(result.code).toBe(1);
    expect(result.err).toContain(problem);
    expect(existsSync(join(sets, "offline"))).toBe(false);
  });

  test("answers a wrong call with its usage", async () => {
    for (const args of [
      ["--source", "cobol"],
      ["--defect", "-1"],
      ["--id", "../up"],
      ["--seed", "a b"],
      ["--source-commit", "main"],
      ["--defect", "0", "--clean", "0"],
      ["--nonsense"],
    ]) {
      const result = await run(args);
      expect(result.code).toBe(2);
      expect(result.err).toContain("usage:");
    }
  });
});

describe("the harness on imported cases", () => {
  const touching = (kind: Case["kind"]) => cases.filter((c) => c.kind === kind);

  test("changes only the files the patch names, and no test file", async () => {
    for (const c of cases) {
      const patched = c.kind === "defect" ? c.head : c.base;
      const patch = git(source.dir, [
        "cat-file",
        "blob",
        `${source.commit}:${patched.patch?.path}`,
      ]);
      const checkout = await prepareCheckout(c, {
        overrides: source.overrides,
        parentDir: scratch,
      });
      try {
        expect(checkout.inputs.changedFiles).toEqual(patchPaths(patch) ?? []);
        expect(checkout.inputs.changedFiles.some(isJavaTestFile)).toBe(false);
        const changed = labelRanges(checkout.inputs.diff);
        for (const label of c.labels ?? [])
          expect(changed).toContainEqual({
            file: label.file,
            ...label.lines,
          });
      } finally {
        checkout.remove();
      }
    }
  });

  test("shows the fix reversed for a defect and forward for a clean", async () => {
    for (const c of [touching("defect")[0], touching("clean")[0]] as Case[]) {
      const project = c.origin.bugId.split("-")[0] as string;
      const repo = join(scratch, project);
      const patched = c.kind === "defect" ? c.head : c.base;
      const index = join(scratch, `${c.id}.index`);
      git(repo, ["read-tree", patched.commit], "", index);
      git(
        repo,
        ["apply", "--cached", "-"],
        git(source.dir, [
          "cat-file",
          "blob",
          `${source.commit}:${patched.patch?.path}`,
        ]),
        index,
      );
      const buggy = git(repo, ["write-tree"], "", index).trim();
      const fixed = git(repo, ["rev-parse", `${patched.commit}^{tree}`]).trim();
      const checkout = await prepareCheckout(c, {
        overrides: source.overrides,
        parentDir: scratch,
      });
      try {
        const trees = ["HEAD^{tree}", "main^{tree}"].map((rev) =>
          git(checkout.dir, ["rev-parse", rev]).trim(),
        );
        expect(trees).toEqual(
          c.kind === "defect" ? [buggy, fixed] : [fixed, buggy],
        );
      } finally {
        checkout.remove();
      }
    }
  });

  test("labels a removal at its point in the head", () => {
    const walrus = cases.find((c) => c.origin.bugId === "Lang-3");
    expect(walrus?.labels?.map((l) => l.lines)).toEqual([
      { start: 11, end: 11 },
    ]);
  });
});

describe("where an import is written", () => {
  test("is benchmark/local/sets without --sets-dir", async () => {
    // Only an existing set directory is probed, so nothing is opened or written.
    const id = `probe-${process.pid}-${Date.now()}`;
    const dir = join(LOCAL_SETS_DIR, id);
    mkdirSync(dir, { recursive: true });
    try {
      const err: string[] = [];
      const code = await importCommand(["--source", "java", "--id", id], {
        run: () => {
          throw new Error("the source must not be opened");
        },
        err: (line) => err.push(line),
      });
      expect(err).toEqual([`${id}: the set directory already exists`]);
      expect(code).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("is stated in the usage text", async () => {
    const err: string[] = [];
    expect(await importCommand([], { err: (line) => err.push(line) })).toBe(2);
    expect(err.join("\n")).toContain("(benchmark/local/sets)");
  });

  test("is refused inside the repository where git does not ignore it", async () => {
    const dir = join(import.meta.dir, `../probe-sets-${process.pid}`);
    try {
      const { code, err } = await run(["--sets-dir", dir, "--id", "tracked"]);
      expect(code).toBe(1);
      expect(err).toContain("git does not ignore");
      expect(existsSync(dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("may be a directory whose parents do not exist yet", async () => {
    const nested = join(scratch, "absent/local/sets");
    const { code, err } = await run([
      "--sets-dir",
      nested,
      ...["--id", "nested", "--defect", "1", "--clean", "0"],
    ]);
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(loadSet("nested", nested).ok).toBe(true);
  });
});
