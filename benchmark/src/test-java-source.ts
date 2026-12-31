/**
 * A made-up research bug set in the Java source's layout, and the made-up
 * project repositories it points at, for the importer's tests. Everything that
 * goes into a commit id is fixed, so the ids are the same on every machine.
 */
import { join } from "node:path";
import { repository } from "./fixture.ts";
import { JAVA_SOURCE_URL, projectUrl } from "./java-source.ts";

type Repo = ReturnType<typeof repository>;

const lines = (...text: string[]) => `${text.join("\n")}\n`;

/** A numbered method body; `change` edits its lines. */
function javaClass(
  name: string,
  change: (body: string[]) => string[] = (b) => b,
) {
  const body = Array.from({ length: 12 }, (_, i) => `    int v${i} = ${i};`);
  return lines(
    `class ${name} {`,
    "  void run() {",
    ...change(body),
    "  }",
    "}",
  );
}

const edit = (b: string[]) =>
  b.map((line, i) => (i === 1 ? "    int v1 = 100;" : line));
const drop = (b: string[]) => b.filter((_, i) => i !== 8 && i !== 9);
const editAndDrop = (b: string[]) => drop(edit(b));

/** The message of each fix; none of it may reach a title or description. */
export const FIX_MESSAGES = {
  "Lang-1": "LANG-9001: Wrap the zebra counter before overflow",
  "Lang-3": "Restore the walrus sentinel assignment",
  "Lang-4": "Stop losing the marmot offset",
  "Lang-5": "Keep the ocelot flag",
  // Only a trailer, so nothing is left to describe the defect with.
  "Lang-6": "git-svn-id: https://example.com/svn/trunk@6 demo",
  "Cli-1": "Reset the pelican cursor between runs",
  "Cli-3": "Honour the narwhal separator",
  "Cli-4": "Correct the ferret notice",
  "Cli-5": "Add the missing heron adapter",
  "Gson-1": "Close the badger scope",
  "Gson-2": "Count the lemur entries once",
  "Gson-3": "Release the otter lock",
  "Gson-4": "Flush the gecko buffer",
} as const;

export interface JavaSource {
  /** The pinned commit of the made-up research set. */
  commit: string;
  /** SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES for it and its projects. */
  overrides: string;
  /** Fixed commit per bug. */
  fixed: Record<string, string>;
  /** The research set's bare repository. */
  dir: string;
}

interface Bug {
  id: string;
  path: string;
  /** How the fixed text differs in the buggy version. */
  change?: (body: string[]) => string[];
  /** The fix adds the file, so the buggy version has none. */
  added?: boolean;
}

/** One commit with the bug, then its fix; returns the fix and the patch. */
function addBug(repo: Repo, key: keyof typeof FIX_MESSAGES, bug: Bug) {
  const name = bug.path.split("/").at(-1)?.replace(".java", "") as string;
  const isJava = bug.path.endsWith(".java");
  const good = isJava ? javaClass(name) : lines("A notice.", "Second line.");
  const bad = isJava ? javaClass(name, bug.change ?? edit) : lines("A notice.");
  const broken = repo.commit(
    `Work on ${name}`,
    bug.added ? {} : { [bug.path]: bad },
  );
  const fix = repo.commit(FIX_MESSAGES[key], { [bug.path]: good });
  return { fixed: fix.sha, patch: repo.diff(fix.sha, broken.sha) };
}

/** A patch without its git headers: git applies it, but no header names a file. */
const withoutGitHeaders = (patch: string) =>
  patch.replace(/^(diff --git|index) .*\n/gm, "");

const PROJECTS: Record<string, Bug[]> = {
  Lang: [
    { id: "1", path: "src/main/java/demo/Zebra.java", change: editAndDrop },
    { id: "3", path: "src/main/java/demo/Walrus.java", change: drop },
    { id: "4", path: "src/main/java/demo/Marmot.java" },
    { id: "5", path: "src/test/java/demo/OcelotTest.java" },
    { id: "6", path: "src/main/java/demo/Tapir.java" },
  ],
  Cli: [
    { id: "1", path: "src/java/demo/Pelican.java" },
    { id: "3", path: "src/java/demo/Narwhal.java" },
    { id: "4", path: "NOTICE.txt" },
    { id: "5", path: "src/java/demo/Heron.java", added: true },
  ],
  Gson: [
    { id: "1", path: "gson/src/main/java/demo/Badger.java" },
    { id: "2", path: "gson/src/main/java/demo/Lemur.java" },
    { id: "3", path: "gson/src/main/java/demo/CleanRoom.java" },
    { id: "4", path: "gson/src/main/java/demo/Gecko.java" },
  ],
};

export function buildJavaSource(root: string): JavaSource {
  const env = process.env;
  const fixed: Record<string, string> = {};
  const locations: Record<string, string> = {};
  const files: Record<string, string> = {};
  const row = (id: string, sha: string) =>
    `${id},${"0".repeat(40)},${sha},X-${id},https://example.com/issues/${id}`;
  const csv = (rows: string[]) =>
    lines(
      "bug.id,revision.id.buggy,revision.id.fixed,report.id,report.url",
      ...rows,
    );

  for (const [project, bugs] of Object.entries(PROJECTS)) {
    const dir = join(root, project);
    const repo = repository(dir, env);
    locations[projectUrl(project) as string] = dir;
    const rows: string[] = [];
    for (const bug of bugs) {
      const key = `${project}-${bug.id}` as keyof typeof FIX_MESSAGES;
      const { fixed: sha, patch } = addBug(repo, key, bug);
      fixed[key] = sha;
      rows.push(row(bug.id, sha));
      files[`framework/projects/${project}/patches/${bug.id}.src.patch`] =
        // Lang-4's patch was made against other text.
        key === "Lang-4" ? patch.replaceAll("v2 = 2", "v2 = 77") : patch;
    }
    // Gson-4's patch also changes Gson-1's file, without naming it.
    if (project === "Gson")
      files["framework/projects/Gson/patches/4.src.patch"] += withoutGitHeaders(
        files["framework/projects/Gson/patches/1.src.patch"] as string,
      );
    // A revision the public repository does not have.
    if (project === "Cli") {
      rows.push(row("2", "e".repeat(40)));
      files["framework/projects/Cli/patches/2.src.patch"] = files[
        "framework/projects/Cli/patches/1.src.patch"
      ] as string;
    }
    files[`framework/projects/${project}/active-bugs.csv`] = csv(rows);
  }
  files["framework/projects/Chart/active-bugs.csv"] = csv([row("1", "1234")]);
  files["framework/projects/lib/README"] = "not a project\n";

  const dir = join(root, "research-set");
  const meta = repository(dir, env);
  const { sha } = meta.commit("Publish the bug set", files);
  locations[JAVA_SOURCE_URL] = dir;
  return { commit: sha, overrides: JSON.stringify(locations), fixed, dir };
}
