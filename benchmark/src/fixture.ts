/**
 * Build the made-up repository the fixture set points at, and the set itself.
 * Everything that goes into a commit id is fixed here, so every machine gets
 * the same ids.
 *
 *   bun benchmark/src/fixture.ts <repo-dir> [set-dir]
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Case, generatedTitle, SET_FILE, type SetInfo } from "./format.ts";
import { contentHash } from "./hash.ts";

/** Never fetched: tests and runs point it at the built repository. */
export const FIXTURE_REPO_URL = "https://example.com/benchmark/parcel-shop.git";

const lines = (...text: string[]) => `${text.join("\n")}\n`;

const price = (comparison: "<" | "<=") =>
  lines(
    "export interface Item {",
    "  cents: number;",
    "  quantity: number;",
    "}",
    "",
    "export function totalCents(items: Item[]): number {",
    "  let total = 0;",
    `  for (let i = 0; i ${comparison} items.length; i++) {`,
    "    total += (items[i]?.cents ?? Number.NaN) * (items[i]?.quantity ?? 1);",
    "  }",
    "  return total;",
    "}",
  );

const inventory = (comparison: ">" | ">=") =>
  lines(
    "export function reserve(stock: number, wanted: number): number {",
    `  if (wanted ${comparison} stock) {`,
    '    throw new Error("not enough stock");',
    "  }",
    "  return stock - wanted;",
    "}",
  );

const slug = (pattern: string) =>
  lines(
    "export function slug(name: string): string {",
    `  return name.trim().toLowerCase().replace(${pattern}, "-");`,
    "}",
  );

const retry = (first: number) =>
  lines(
    "export function delaysMs(attempts: number): number[] {",
    "  const delays: number[] = [];",
    `  for (let i = ${first}; i < attempts; i++) delays.push(100 * 2 ** i);`,
    "  return delays;",
    "}",
  );

function isolatedEnv(base: NodeJS.ProcessEnv, date: string) {
  const env = Object.fromEntries(
    Object.entries(base).filter(([key]) => !key.startsWith("GIT_")),
  );
  return {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture Author",
    GIT_AUTHOR_EMAIL: "author@example.com",
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: "Fixture Author",
    GIT_COMMITTER_EMAIL: "author@example.com",
    GIT_COMMITTER_DATE: date,
  };
}

const dateOf = (day: number) => `2026-01-0${day}T12:00:00Z`;

/** Writes commits with plumbing only: no working tree, hooks or filters. */
function repository(dir: string, env: NodeJS.ProcessEnv) {
  const git = (args: string[], input = "", date = dateOf(1)) => {
    const result = Bun.spawnSync(
      ["git", "-c", "core.attributesFile=/dev/null", ...args],
      {
        cwd: dir,
        env: isolatedEnv(env, date),
        stdin: new TextEncoder().encode(input),
      },
    );
    if (result.exitCode !== 0)
      throw new Error(`git ${args[0]} failed: ${result.stderr.toString()}`);
    return result.stdout.toString();
  };
  mkdirSync(dir, { recursive: true });
  git([
    "init",
    "--quiet",
    "--bare",
    "--template=",
    "--initial-branch=main",
    "--object-format=sha1",
  ]);

  let head: string | undefined;
  let day = 0;
  return {
    commit(message: string, files: Record<string, string>) {
      day += 1;
      for (const [path, text] of Object.entries(files)) {
        const blob = git(
          ["hash-object", "-w", "--stdin", "--no-filters"],
          text,
        ).trim();
        git(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`]);
      }
      const tree = git(["write-tree"]).trim();
      const parent = head ? ["-p", head] : [];
      head = git(
        ["commit-tree", tree, ...parent],
        `${message}\n`,
        dateOf(day),
      ).trim();
      git(["update-ref", "refs/heads/main", head]);
      return { sha: head, date: dateOf(day) };
    },
    diff: (from: string, to: string) =>
      git(["diff-tree", "-p", "--no-renames", "--full-index", from, to]),
  };
}

function buildRepo(dir: string, env: NodeJS.ProcessEnv): Case[] {
  if (existsSync(dir) && readdirSync(dir).length > 0)
    throw new Error("the repository directory is not empty");
  const repo = repository(dir, env);

  const first = repo.commit("Start the shop", {
    "README.md": lines("# Parcel shop", "", "A made-up project."),
    "src/price.ts": price("<"),
    "src/inventory.ts": inventory(">="),
    "src/slug.ts": slug("/ /g"),
    "src/retry.ts": retry(1),
  });
  const offByOne = repo.commit("Tidy the price loop", {
    "src/price.ts": price("<="),
  });
  const priceFix = repo.commit("Stop at the last item", {
    "src/price.ts": price("<"),
  });
  const stockFix = repo.commit("Allow reserving all remaining stock", {
    "src/inventory.ts": inventory(">"),
  });
  const slugFix = repo.commit("Collapse runs of spaces in slugs", {
    "src/slug.ts": slug("/\\s+/g"),
  });
  const retryFix = repo.commit("Include the first retry delay", {
    "src/retry.ts": retry(0),
  });
  const patches = repo.commit("Publish patches", {
    "patches/inventory.patch": repo.diff(priceFix.sha, stockFix.sha),
    "patches/slug.patch": repo.diff(stockFix.sha, slugFix.sha),
  });

  const patch = (name: string, direction: "forward" | "reverse") => ({
    repo: FIXTURE_REPO_URL,
    commit: patches.sha,
    path: `patches/${name}.patch`,
    direction,
  });
  const common = (
    number: number,
    bugId: string,
    head: { date: string },
    path: string,
  ) => ({
    id: `case-00${number}`,
    repo: FIXTURE_REPO_URL,
    headDate: head.date,
    title: generatedTitle([path]),
    description: "",
    origin: { set: "parcel-shop", bugId },
    provenance: {
      derivation: "written by the fixture script",
      toolVersion: "1",
    },
  });
  const label = (
    file: string,
    line: number,
    description: string,
    fixCommit: string,
  ) => ({
    file,
    lines: { start: line, end: line },
    description,
    category: "bug",
    areas: ["logic"],
    evidence: { fixCommit },
  });

  return [
    {
      ...common(1, "1", offByOne, "src/price.ts"),
      head: { commit: offByOne.sha },
      base: { commit: first.sha },
      kind: "defect",
      labels: [
        label(
          "src/price.ts",
          8,
          "The loop runs one index past the last item, so the total is not a number.",
          priceFix.sha,
        ),
      ],
    },
    {
      ...common(2, "2", stockFix, "src/inventory.ts"),
      head: { commit: stockFix.sha, patch: patch("inventory", "reverse") },
      base: { commit: stockFix.sha },
      kind: "defect",
      labels: [
        label(
          "src/inventory.ts",
          2,
          "Reserving exactly the remaining stock is refused.",
          stockFix.sha,
        ),
      ],
    },
    {
      ...common(3, "3", stockFix, "src/slug.ts"),
      head: { commit: stockFix.sha, patch: patch("slug", "forward") },
      base: { commit: stockFix.sha },
      kind: "clean",
      cleanReason: "The change is the published fix for a known bug.",
    },
    {
      ...common(4, "4", slugFix, "src/retry.ts"),
      head: {
        commit: slugFix.sha,
        pathsFrom: { commit: retryFix.sha, paths: ["src/retry.ts"] },
      },
      base: { commit: slugFix.sha },
      kind: "clean",
      cleanReason: "The change is the source part of a later fix.",
    },
  ];
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function writeSet(dir: string, cases: Case[]): void {
  const files = cases.map((c) => ({
    name: `${c.id}.json`,
    bytes: new TextEncoder().encode(json(c)),
  }));
  const set: SetInfo = {
    id: "fixture",
    version: "1",
    description: "A made-up set for testing the harness.",
    purpose: "proof-of-concept",
    titles: "generated",
    sources: [{ name: "parcel-shop", license: "MIT" }],
    contentHash: contentHash(files),
  };
  mkdirSync(dir, { recursive: true });
  for (const { name, bytes } of files) writeFileSync(join(dir, name), bytes);
  writeFileSync(join(dir, SET_FILE), json(set));
}

/** `repoDir` becomes a bare repository; `setDir`, when given, gets the set. */
export function buildFixture(
  repoDir: string,
  setDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const cases = buildRepo(repoDir, env);
  if (setDir) writeSet(setDir, cases);
}

if (import.meta.main) {
  const [repoDir, setDir] = process.argv.slice(2);
  if (!repoDir) {
    console.error("usage: bun benchmark/src/fixture.ts <repo-dir> [set-dir]");
    process.exit(2);
  }
  buildFixture(repoDir, setDir);
  console.log(
    `SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES=${JSON.stringify({
      [FIXTURE_REPO_URL]: resolve(repoDir),
    })}`,
  );
}
