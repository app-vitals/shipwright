/**
 * The Python research bug set (BugsInPy): its bug metadata and published
 * patches, read with git at one pinned commit, and each project's public
 * repository. Its scripts and requirements are never read and nothing from any
 * repository is executed. What it holds is untrusted: names, URLs, revisions and
 * paths are checked before use.
 */
import { join } from "node:path";
import { fetchLocation } from "./checkout.ts";
import { patchPaths } from "./import-cases.ts";
import type { Project } from "./import-selection.ts";
import {
  commitDateAndMessage,
  commitParents,
  fetchPublic,
  type Loaded,
  type OpenOptions,
  openMetadata,
  printable,
  type Skip,
  type Source,
} from "./source.ts";

export const PYTHON_SOURCE_URL = "https://github.com/soarsmu/BugsInPy";
export const PYTHON_SOURCE_COMMIT = "11c5f1eea954a42132cfd06bf257766a7963e0fd";

/** `key="value"` lines, with or without spaces around the sign. */
export function parseInfo(text: string): Map<string, string> {
  const info = new Map<string, string>();
  for (const line of text.split("\n")) {
    const [, key, value] =
      /^\s*(\w+)\s*=\s*"([^"]*)"\s*$/.exec(line.trimEnd()) ?? [];
    if (key !== undefined) info.set(key, value as string);
  }
  return info;
}

const GITHUB_URL =
  /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([\w.-]{1,100}?)(\.git)?\/?$/;

/** The clone URL of a public GitHub repository; undefined for anything else. */
export function repoUrl(url: string): string | undefined {
  const [, owner, repo] = GITHUB_URL.exec(url) ?? [];
  if (repo === undefined || repo === "." || repo === "..") return undefined;
  return `https://github.com/${owner}/${repo}.git`;
}

export function isPythonTestFile(path: string): boolean {
  const parts = path.split("/");
  const name = parts.pop() as string;
  return (
    parts.some((dir) => /^(test|tests|testing)$/.test(dir)) ||
    /^(test_.*|.*_test|conftest|tests)\.py$/.test(name)
  );
}

/** A name that can be part of a case id. */
const PROJECT_NAME = /^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/;
const BUG_ID = /^[1-9]\d{0,5}$/;
const COMMIT = /^[0-9a-f]{40}$/;
/** git cannot fetch one of these; the source gives some buggy commits so. */
const ABBREVIATED = /^[0-9a-f]{7,39}$/;

export async function openPythonSource(options: OpenOptions): Promise<Source> {
  const { git, work, commit, overrides } = options;
  const metadata = await openMetadata(PYTHON_SOURCE_URL, options);

  const projects: Project[] = [];
  const skipped: Skip[] = [];
  const repos = new Map<string, string>();
  for (const name of await metadata.list("projects")) {
    const info = await metadata.read(`projects/${name}/project.info`);
    if (info === undefined) continue;
    const skip = (reason: string) =>
      skipped.push({ id: printable(name), reason });
    if (!PROJECT_NAME.test(name)) {
      skip("its name cannot be part of a case id");
      continue;
    }
    const repo = repoUrl(parseInfo(info).get("github_url") ?? "");
    if (repo === undefined) {
      skip("its repository is not a public GitHub URL");
      continue;
    }
    const folder = `projects/${name}`;
    if (!(await metadata.list(folder)).includes("bugs")) {
      skip("it lists no bugs");
      continue;
    }
    repos.set(name, repo);
    const bugIds = await metadata.list(`${folder}/bugs`);
    projects.push({ name, bugIds: bugIds.filter((id) => BUG_ID.test(id)) });
  }

  const locations: Record<string, string> = {
    [PYTHON_SOURCE_URL]: metadata.dir,
  };

  async function load(project: string, bugId: string): Promise<Loaded> {
    const at = `projects/${project}/bugs/${bugId}`;
    const info = parseInfo((await metadata.read(`${at}/bug.info`)) ?? "");
    const buggyId = info.get("buggy_commit_id") ?? "";
    const fixed = info.get("fixed_commit_id") ?? "";
    const abbreviated = !COMMIT.test(buggyId);
    if (!COMMIT.test(fixed) || (abbreviated && !ABBREVIATED.test(buggyId)))
      return { skip: "bug.info does not name its two commits" };

    const path = `${at}/bug_patch.txt`;
    const patch = await metadata.read(path);
    if (patch === undefined) return { skip: "no published patch" };
    const paths = patchPaths(patch);
    if (paths === null)
      return { skip: "the patch names a path that is not supported" };
    if (!paths.some((p) => p.endsWith(".py")))
      return { skip: "the fix changes no source file" };
    if (paths.some(isPythonTestFile))
      return { skip: "the patch changes a test file" };

    const repo = repos.get(project) as string;
    const dir = join(work, `project-${project}`);
    const location = fetchLocation(repo, overrides);
    if (!(await fetchPublic(git, dir, location, fixed)))
      return { skip: "the fixed commit is not in the public repository" };

    let buggy = buggyId;
    if (abbreviated) {
      // Only a parent of the fixed commit can be verified; never guess.
      const [parent, ...others] = (await commitParents(git, dir, fixed)).filter(
        (id) => id.startsWith(buggyId),
      );
      if (parent === undefined || others.length > 0)
        return {
          skip: "the abbreviated buggy commit is not a parent of the fixed commit",
        };
      buggy = parent;
    }
    if (!(await fetchPublic(git, dir, location, buggy)))
      return { skip: "the buggy commit is not in the public repository" };
    // A ref, so that the harness can fetch it from this copy.
    await git.run(dir, ["update-ref", `refs/bugs/${bugId}`, buggy]);
    locations[repo] = dir;

    const { date } = await commitDateAndMessage(git, dir, buggy);
    const { message } = await commitDateAndMessage(git, dir, fixed);
    return {
      bug: {
        repo,
        fixCommit: fixed,
        headDate: date,
        message,
        buggy: { commit: buggy },
        fixed: {
          commit: buggy,
          patch: {
            repo: PYTHON_SOURCE_URL,
            commit,
            path,
            direction: "forward",
          },
        },
        patchPaths: paths,
      },
    };
  }

  return {
    id: "python",
    origin: "bugsinpy",
    derivation: `BugsInPy at ${commit}: the buggy commit, and that commit with the published patch applied`,
    info: {
      name: "BugsInPy",
      license: "Not confirmed: no license file in the repository",
      url: PYTHON_SOURCE_URL,
      citation:
        "R. Widyasari et al. BugsInPy: a database of existing bugs in Python programs to enable controlled testing and debugging studies. ESEC/FSE 2020. https://doi.org/10.1145/3368089.3417943",
    },
    projects,
    skipped,
    locations,
    isTestFile: isPythonTestFile,
    load,
  };
}
