/**
 * The Java research bug set (Defects4J): its bug metadata and published patches,
 * read with git at one pinned commit, and each project's public repository. None
 * of its build tooling is used and nothing from any repository is executed. What
 * it holds is untrusted: ids, revisions and paths are checked before use.
 */
import { join } from "node:path";
import { fetchLocation } from "./checkout.ts";
import { patchPaths } from "./import-cases.ts";
import type { Project } from "./import-selection.ts";
import {
  commitDateAndMessage,
  fetchPublic,
  type Loaded,
  type OpenOptions,
  openMetadata,
  printable,
  type Skip,
  type Source,
} from "./source.ts";

export const JAVA_SOURCE_URL = "https://github.com/rjust/defects4j";
export const JAVA_SOURCE_COMMIT = "8c16da8230843cdc918eaf4ddb449637f02b83c6";

const PUBLIC_REPOS: Record<string, string> = {
  Cli: "apache/commons-cli",
  Closure: "google/closure-compiler",
  Codec: "apache/commons-codec",
  Collections: "apache/commons-collections",
  Compress: "apache/commons-compress",
  Csv: "apache/commons-csv",
  Gson: "google/gson",
  JacksonCore: "FasterXML/jackson-core",
  JacksonDatabind: "FasterXML/jackson-databind",
  JacksonXml: "FasterXML/jackson-dataformat-xml",
  Jsoup: "jhy/jsoup",
  JxPath: "apache/commons-jxpath",
  Lang: "apache/commons-lang",
  Math: "apache/commons-math",
  Mockito: "mockito/mockito",
  Time: "JodaOrg/joda-time",
};

const NO_GIT: Record<string, string> = {
  Chart: "its history is in Subversion, not a public git repository",
};

/** The project's public git repository; undefined when it has none. */
export function projectUrl(project: string): string | undefined {
  return Object.hasOwn(PUBLIC_REPOS, project)
    ? `https://github.com/${PUBLIC_REPOS[project]}.git`
    : undefined;
}

export function isJavaTestFile(path: string): boolean {
  const parts = path.split("/");
  const name = parts.pop() as string;
  return (
    parts.some((dir) => dir === "test" || dir === "tests") ||
    /(Test|Tests|TestCase)\.java$|^Test[A-Z0-9_]\w*\.java$/.test(name)
  );
}

const CSV_HEADER =
  "bug.id,revision.id.buggy,revision.id.fixed,report.id,report.url";

export function parseBugs(
  csv: string,
): { id: string; fixed: string; url: string }[] {
  const [header, ...rows] = csv.split(/\r?\n/);
  if (header !== CSV_HEADER)
    throw new Error("active-bugs.csv does not have the expected header");
  const bugs = new Map<string, { id: string; fixed: string; url: string }>();
  for (const row of rows) {
    const [id = "", , fixed = "", , ...url] = row.split(",");
    if (/^[1-9]\d{0,5}$/.test(id) && /^[0-9a-f]{40}$/.test(fixed))
      bugs.set(id, { id, fixed, url: url.join(",") });
  }
  return [...bugs.values()];
}

export async function openJavaSource(options: OpenOptions): Promise<Source> {
  const { git, work, commit, overrides } = options;
  const metadata = await openMetadata(JAVA_SOURCE_URL, options);
  const read = (path: string) => metadata.read(`framework/projects/${path}`);

  const names = await metadata.list("framework/projects");
  const projects: Project[] = [];
  const skipped: Skip[] = [];
  const rows = new Map<string, { fixed: string; url: string }>();
  for (const name of names) {
    const csv = await read(`${name}/active-bugs.csv`);
    if (csv === undefined) continue;
    if (projectUrl(name) === undefined) {
      const reason = NO_GIT[name] ?? "no public git repository is known for it";
      skipped.push({ id: printable(name), reason });
      continue;
    }
    const bugs = parseBugs(csv);
    projects.push({ name, bugIds: bugs.map((b) => b.id) });
    for (const bug of bugs) rows.set(`${name}-${bug.id}`, bug);
  }

  const locations: Record<string, string> = {
    [JAVA_SOURCE_URL]: metadata.dir,
  };

  async function load(project: string, bugId: string): Promise<Loaded> {
    const { fixed, url } = rows.get(`${project}-${bugId}`) as {
      fixed: string;
      url: string;
    };
    const path = `${project}/patches/${bugId}.src.patch`;
    const patch = await read(path);
    if (patch === undefined) return { skip: "no published patch" };
    const paths = patchPaths(patch);
    if (paths === null)
      return { skip: "the patch names a path that is not supported" };
    if (!paths.some((p) => p.endsWith(".java")))
      return { skip: "the fix changes no source file" };
    if (paths.some(isJavaTestFile))
      return { skip: "the patch changes a test file" };

    const repo = projectUrl(project) as string;
    const dir = join(work, `project-${project}`);
    const location = fetchLocation(repo, overrides);
    if (!(await fetchPublic(git, dir, location, fixed)))
      return { skip: "the fixed commit is not in the public repository" };
    // A ref, so that the harness can fetch it from this copy.
    await git.run(dir, ["update-ref", `refs/bugs/${bugId}`, fixed]);
    locations[repo] = dir;

    const { date, message } = await commitDateAndMessage(git, dir, fixed);
    return {
      bug: {
        repo,
        fixCommit: fixed,
        headDate: date,
        message,
        issue: url,
        buggy: {
          commit: fixed,
          patch: {
            repo: JAVA_SOURCE_URL,
            commit,
            path: `framework/projects/${path}`,
            direction: "forward",
          },
        },
        fixed: { commit: fixed },
        patchPaths: paths,
      },
    };
  }

  return {
    id: "java",
    origin: "defects4j",
    derivation: `Defects4J at ${commit}: the fixed commit, and that commit with the published source patch applied`,
    info: {
      name: "Defects4J",
      license: "MIT",
      url: JAVA_SOURCE_URL,
      citation:
        "R. Just, D. Jalali, M. D. Ernst. Defects4J: a database of existing faults to enable controlled testing studies for Java programs. ISSTA 2014. https://doi.org/10.1145/2610384.2628055",
    },
    projects,
    skipped,
    locations,
    isTestFile: isJavaTestFile,
    load,
  };
}
