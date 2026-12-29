/**
 * A made-up research bug set in the Python source's layout, and the made-up
 * project repositories it points at, for the importer's tests. Everything that
 * goes into a commit id is fixed, so the ids are the same on every machine.
 */
import { join } from "node:path";
import { repository } from "./fixture.ts";
import { PYTHON_SOURCE_URL } from "./python-source.ts";

type Repo = ReturnType<typeof repository>;

const lines = (...text: string[]) => `${text.join("\n")}\n`;

/** A module with one function; `value` is what its second line assigns. */
const module = (name: string, value: number) =>
  lines(
    `def ${name}():`,
    "    v0 = 0",
    `    v1 = ${value}`,
    ...Array.from({ length: 8 }, (_, i) => `    v${i + 2} = ${i + 2}`),
    "    return v1",
  );

/** The message of each fix; none of it may reach a title or description. */
export const PYTHON_FIX_MESSAGES = {
  "Alpha-1": "Wrap the zebra counter before overflow",
  "Alpha-2": "Restore the walrus sentinel assignment",
  "Alpha-3": "Stop losing the marmot offset",
  "Alpha-4": "Keep the ocelot flag",
  "Alpha-5": "Reset the pelican cursor between runs",
  "Alpha-6": "Correct the ferret notice",
  "Alpha-7": "Honour the narwhal separator",
  "Alpha-8": "Add the missing heron adapter",
  "beta-kit-1": "Close the badger scope",
  "beta-kit-2": "Count the lemur entries once",
  "beta-kit-3": "Release the otter lock",
  "beta-kit-4": "Flush the gecko buffer",
  "beta-kit-5": "Drain the tapir queue",
} as const;

type Key = keyof typeof PYTHON_FIX_MESSAGES;

export interface PythonSource {
  /** The pinned commit of the made-up research set. */
  commit: string;
  /** SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES for it and its projects. */
  overrides: string;
  /** Per bug, the full ids of its two commits. */
  buggy: Record<string, string>;
  fixed: Record<string, string>;
  /** The research set's bare repository. */
  dir: string;
}

export const pythonRepoUrl = (name: string) =>
  `https://github.com/demo/${name}.git`;

/** One commit with the bug, then its fix; the patch goes buggy to fixed. */
function addBug(repo: Repo, key: Key, paths: string[]) {
  const name = `f_${key.toLowerCase().replace(/\W/g, "_")}`;
  const text = (path: string, good: boolean) =>
    path.endsWith(".py")
      ? module(name, good ? 1 : 100)
      : lines("A notice.", good ? "Fixed." : "Broken.");
  const at = (good: boolean) =>
    Object.fromEntries(paths.map((p) => [p, text(p, good)]));
  const buggy = repo.commit(`Work on ${name}`, at(false));
  const fixed = repo.commit(PYTHON_FIX_MESSAGES[key], at(true));
  return {
    buggy: buggy.sha,
    fixed: fixed.sha,
    patch: repo.diff(buggy.sha, fixed.sha),
  };
}

const PROJECTS: Record<string, Record<string, string[]>> = {
  Alpha: {
    "1": ["alpha/zebra.py"],
    "2": ["alpha/walrus.py"],
    "3": ["alpha/marmot.py"],
    "4": ["alpha/ocelot.py"],
    "5": ["alpha/pelican.py", "tests/test_pelican.py"],
    "6": ["NOTICE.txt"],
    "7": ["alpha/narwhal.py"],
    "8": ["alpha/heron.py"],
  },
  "beta-kit": {
    "1": ["beta/badger.py"],
    "2": ["beta/lemur.py"],
    "3": ["beta/otter.py", "docs/otter.txt"],
    "4": ["beta/gecko.py"],
    "5": ["beta/tapir.py"],
  },
};

const MISSING = "e".repeat(40);

/** What a bug's bug.info says in place of its commits' own ids. */
function bugInfo(key: Key, buggy: string, fixed: string): string {
  const info = (b: string, f: string, separator = "=") =>
    lines(
      'python_version="3.8.3"',
      `buggy_commit_id="${b}"`,
      `fixed_commit_id${separator}"${f}"`,
      'test_file="tests/test_demo.py"',
    );
  // Abbreviated, as one project of the source has them.
  if (key === "Alpha-2") return info(buggy.slice(0, 7), fixed, " =");
  if (key === "Alpha-3") return info("0000000", fixed);
  if (key === "Alpha-4") return info(buggy, MISSING);
  if (key === "Alpha-8") return info("--upload-pack=x", fixed);
  if (key === "beta-kit-4") return info(MISSING, fixed);
  return info(buggy, fixed);
}

export function buildPythonSource(root: string): PythonSource {
  const env = process.env;
  const buggy: Record<string, string> = {};
  const fixed: Record<string, string> = {};
  const locations: Record<string, string> = {};
  const files: Record<string, string> = {};
  const projectInfo = (url: string) =>
    lines(`github_url="${url}"  `, 'status="OK" ');

  for (const [project, bugs] of Object.entries(PROJECTS)) {
    const dir = join(root, project);
    const repo = repository(dir, env);
    locations[pythonRepoUrl(project)] = dir;
    // One URL has a trailing slash, as in the source.
    files[`projects/${project}/project.info`] = projectInfo(
      `https://github.com/demo/${project}${project === "Alpha" ? "/" : ""}`,
    );
    for (const [id, paths] of Object.entries(bugs)) {
      const key = `${project}-${id}` as Key;
      const made = addBug(repo, key, paths);
      buggy[key] = made.buggy;
      fixed[key] = made.fixed;
      const at = `projects/${project}/bugs/${id}`;
      files[`${at}/bug.info`] = bugInfo(key, made.buggy, made.fixed);
      files[`${at}/bug_patch.txt`] =
        // Alpha-7's patch was made against other text.
        key === "Alpha-7"
          ? made.patch.replaceAll("v2 = 2", "v2 = 77")
          : made.patch;
    }
  }
  files["projects/gamma/project.info"] = projectInfo(
    "git://example.com/demo/gamma",
  );
  files["projects/gamma/bugs/1/bug.info"] = bugInfo(
    "Alpha-1",
    MISSING,
    MISSING,
  );
  files["projects/README.md"] = "not a project\n";

  const dir = join(root, "research-set");
  const { sha } = repository(dir, env).commit("Publish the bug set", files);
  locations[PYTHON_SOURCE_URL] = dir;
  return {
    commit: sha,
    overrides: JSON.stringify(locations),
    buggy,
    fixed,
    dir,
  };
}
