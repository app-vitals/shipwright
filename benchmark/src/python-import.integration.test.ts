/**
 * The import command on a made-up research set in the Python source's layout,
 * with real git: what it writes, what it skips and why, and what the harness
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
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareCheckout } from "./checkout.ts";
import type { Case } from "./format.ts";
import { type GitRunner, spawnGit } from "./git-command.ts";
import { importCommand } from "./import.ts";
import { labelRanges, patchPaths } from "./import-cases.ts";
import { isPythonTestFile, PYTHON_SOURCE_URL } from "./python-source.ts";
import { loadSet } from "./set-loader.ts";
import {
  buildPythonSource,
  PYTHON_FIX_MESSAGES,
  type PythonSource,
  pythonRepoUrl,
} from "./test-python-source.ts";

// Each import runs real git many times over.
setDefaultTimeout(30_000);

const scratch = mkdtempSync(join(tmpdir(), "benchmark-import-python-"));
const sets = join(scratch, "sets");
let source: PythonSource;

async function run(args: string[], runner: GitRunner = spawnGit) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await importCommand(
    [
      "--source",
      "python",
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
const bugId = (c: Case) => c.origin.bugId as keyof typeof PYTHON_FIX_MESSAGES;

function git(dir: string, args: string[], stdin = "", index?: string) {
  const result = Bun.spawnSync(["git", "-C", dir, ...args], {
    env: { ...process.env, ...(index ? { GIT_INDEX_FILE: index } : {}) },
    stdin: new TextEncoder().encode(stdin),
  });
  if (result.exitCode !== 0)
    throw new Error(`git ${args[0]}: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

/** Every bug of the made-up set that passes the mechanical checks. */
const USABLE = [
  "Alpha-1",
  "Alpha-2",
  "beta-kit-1",
  "beta-kit-2",
  "beta-kit-3",
  "beta-kit-5",
];
/** Asks for more than there is, so the whole queue is walked. */
const EVERYTHING = ["--defect", "9", "--clean", "9"];
let all: Awaited<ReturnType<typeof run>>;
let cases: Case[];

beforeAll(async () => {
  source = buildPythonSource(scratch);
  all = await run(["--id", "all", ...EVERYTHING]);
  cases = load("all");
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("python import", () => {
  test("writes a valid proof-of-concept set of both kinds", () => {
    expect(all.err).toBe("");
    expect(all.code).toBe(0);
    const set = loadSet("all", sets);
    expect(set.ok && set.set).toMatchObject({
      purpose: "proof-of-concept",
      titles: "generated",
      sources: [
        {
          name: "BugsInPy",
          license: "Not confirmed: no license file in the repository",
          url: PYTHON_SOURCE_URL,
          citation: expect.stringContaining(
            "https://doi.org/10.1145/3368089.3417943",
          ),
        },
      ],
    });
    expect(cases.filter((c) => c.kind === "defect")).toHaveLength(3);
    expect(cases.filter((c) => c.kind === "clean")).toHaveLength(3);
    expect(bugs(cases)).toEqual(USABLE);
  });

  test("lists every skipped bug and project with its reason", () => {
    for (const line of [
      "gamma: its repository is not a public GitHub URL",
      "Alpha-3: the abbreviated buggy commit is not a parent of the fixed commit",
      "Alpha-4: the fixed commit is not in the public repository",
      "Alpha-5: the patch changes a test file",
      "Alpha-6: the fix changes no source file",
      "Alpha-7: the published patch does not apply cleanly",
      "Alpha-8: bug.info does not name its two commits",
      "beta-kit-4: the buggy commit is not in the public repository",
      "only 3 of 9 defect and 3 of 9 clean",
    ])
      expect(all.out).toContain(line);
  });

  test("builds both sides from the buggy commit and the published patch", () => {
    for (const c of cases) {
      const key = bugId(c);
      const [project, n] = [
        key.slice(0, key.lastIndexOf("-")),
        key.slice(key.lastIndexOf("-") + 1),
      ];
      expect(c.id).toBe(`python-${key.toLowerCase()}`);
      expect(c.repo).toBe(pythonRepoUrl(project));
      const plain = { commit: source.buggy[key] as string };
      const patched = {
        ...plain,
        patch: {
          repo: PYTHON_SOURCE_URL,
          commit: source.commit,
          path: `projects/${project}/bugs/${n}/bug_patch.txt`,
          direction: "forward" as const,
        },
      };
      expect([c.head, c.base]).toEqual(
        c.kind === "defect" ? [plain, patched] : [patched, plain],
      );
      // The buggy commit's date, not the fix's.
      const date = git(join(scratch, project), [
        "show",
        "--no-patch",
        "--format=%cI",
        plain.commit,
      ]);
      expect(Date.parse(c.headDate)).toBe(Date.parse(date.trim()));
    }
    expect(JSON.stringify(files("all"))).not.toContain("v1 = 1");
  });

  test("takes the label from the fix commit and nothing else does", () => {
    for (const c of cases) {
      const message = PYTHON_FIX_MESSAGES[bugId(c)];
      expect(c.description).toBe("");
      expect(c.title).toMatch(/^Change \S+( and 1 more file)?$/);
      for (const word of message.split(/\W+/).filter((w) => w.length > 4))
        expect(c.title.toLowerCase()).not.toContain(` ${word.toLowerCase()} `);
      if (c.kind !== "defect") continue;
      for (const label of c.labels ?? []) {
        expect(label.description).toBe(message);
        expect(label.evidence).toEqual({
          fixCommit: source.fixed[bugId(c)] as string,
        });
      }
    }
  });

  test("makes defect and clean cases of a bug exact mirrors", async () => {
    await run(["--id", "defects", "--defect", "9", "--clean", "0"]);
    await run(["--id", "cleans", "--defect", "0", "--clean", "9"]);
    const cleans = new Map(load("cleans").map((c) => [c.id, c]));
    const defects = load("defects");
    expect(bugs(defects)).toEqual(USABLE);
    expect(cleans.size).toBe(USABLE.length);
    for (const defect of defects) {
      const clean = cleans.get(defect.id) as Case;
      expect([clean.head, clean.base]).toEqual([defect.base, defect.head]);
      expect([clean.title, clean.description, clean.headDate]).toEqual([
        defect.title,
        defect.description,
        defect.headDate,
      ]);
      expect(defect.id).not.toMatch(/defect|clean/);
    }
  });

  test("is byte-identical when run again", async () => {
    await run(["--id", "again", ...EVERYTHING]);
    const { "set.json": first, ...one } = files("all");
    const { "set.json": second, ...two } = files("again");
    expect(two).toEqual(one);
    expect(second).toBe((first as string).replace('"all"', '"again"'));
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

  test("ends the import when a project fetch fails unexpectedly", async () => {
    const problem = "fatal: Could not resolve host: github.com";
    const result = await run(["--id", "offline", ...EVERYTHING], (command) =>
      command.argv.includes("fetch") && /\/project-[\w-]+$/.test(command.cwd)
        ? Promise.resolve({
            exitCode: 128,
            stdout: new Uint8Array(),
            stderr: problem,
          })
        : spawnGit(command),
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain(problem);
    expect(() => readdirSync(join(sets, "offline"))).toThrow();
  });
});

describe("the harness on imported Python cases", () => {
  test("shows the published patch, forward or reversed, and no test file", async () => {
    for (const c of cases) {
      const patched = c.kind === "defect" ? c.base : c.head;
      const patch = git(source.dir, [
        "cat-file",
        "blob",
        `${source.commit}:${patched.patch?.path}`,
      ]);
      const repo = join(scratch, bugId(c).slice(0, bugId(c).lastIndexOf("-")));
      const index = join(scratch, `${c.id}.index`);
      git(repo, ["read-tree", patched.commit], "", index);
      git(repo, ["apply", "--cached", "-"], patch, index);
      const fixed = git(repo, ["write-tree"], "", index).trim();
      const buggy = git(repo, ["rev-parse", `${patched.commit}^{tree}`]).trim();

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
        expect(checkout.inputs.changedFiles).toEqual(patchPaths(patch) ?? []);
        expect(checkout.inputs.changedFiles.some(isPythonTestFile)).toBe(false);
        const changed = labelRanges(checkout.inputs.diff);
        for (const label of c.labels ?? [])
          expect(changed).toContainEqual({ file: label.file, ...label.lines });
      } finally {
        checkout.remove();
      }
    }
  });
});
