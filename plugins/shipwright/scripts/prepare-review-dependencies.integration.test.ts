import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type Installer,
  realInstall,
  realIo,
  run,
} from "./prepare-review-dependencies";
import { realGit } from "./prepare-review-siblings";

/**
 * Real git in temp dirs, offline. The fixture only has workspace and local-file
 * dependencies, so a real `bun install` needs no network.
 */

let tmp: string;
let clone: string;
let worktree: string;

const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });

const bunInstall = (cwd: string) =>
  execFileSync(process.execPath, ["install", "--ignore-scripts"], {
    cwd,
    env: { PATH: process.env.PATH, HOME: join(tmp, "home") },
    stdio: "ignore",
  });

function write(root: string, files: Record<string, unknown>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(
      join(root, path),
      typeof content === "string" ? content : JSON.stringify(content),
    );
  }
}

function commit(cwd: string) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "c");
}

/** Path → content or link target of everything outside `.git`. */
function snapshot(dir: string, prefix = ""): string[] {
  return readdirSync(join(dir, prefix))
    .filter((n) => n !== ".git")
    .sort()
    .flatMap((name) => {
      const rel = join(prefix, name);
      const at = join(dir, rel);
      const st = lstatSync(at);
      if (st.isSymbolicLink()) return [`${rel} -> ${readlinkSync(at)}`];
      if (st.isDirectory()) return [rel, ...snapshot(dir, rel)];
      return [`${rel}: ${readFileSync(at, "utf8")}`];
    });
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "review-deps-it-")));
  clone = join(tmp, "clone");
  worktree = join(tmp, "wt");
  write(clone, {
    "package.json": {
      name: "root",
      private: true,
      workspaces: ["packages/*"],
      dependencies: { dep: "file:./vendor/dep" },
      trustedDependencies: ["dep"],
      scripts: { postinstall: "touch ROOT_SCRIPT_RAN" },
    },
    "packages/a/package.json": { name: "a", version: "1.0.0" },
    "packages/b/package.json": {
      name: "b",
      version: "1.0.0",
      dependencies: { a: "workspace:*" },
    },
    "vendor/dep/package.json": {
      name: "dep",
      version: "1.0.0",
      scripts: { postinstall: "touch DEP_SCRIPT_RAN" },
    },
    ".gitignore": "node_modules\n",
  });
  bunInstall(clone);
  rmSync(join(clone, "node_modules"), { recursive: true, force: true });
  rmSync(join(clone, "packages/b/node_modules"), {
    recursive: true,
    force: true,
  });
  git(clone, "init", "-q", "-b", "main");
  commit(clone);
  git(clone, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(clone, "worktree", "add", "-q", worktree, "-b", "pr");
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

async function prepare(
  extra: Record<string, unknown> = {},
  install: Installer = realInstall,
) {
  const input = { pr: 7, worktree, base: "main", workspaceRoot: tmp, ...extra };
  return run(JSON.stringify(input), {
    env: { PATH: process.env.PATH },
    git: realGit,
    io: realIo,
    install,
  });
}

const depsFile = () => join(tmp, "state/reviews/pr_7_dependencies.txt");

/** An installer that records that it was asked to run. */
function spy() {
  const calls: string[][] = [];
  const install: Installer = async (cmd) => {
    calls.push(cmd);
    return { code: 1, timedOut: false };
  };
  return { calls, install };
}

describe("install in the review worktree", () => {
  it("installs without lifecycle scripts, is repeatable, and cleans up", async () => {
    const before = snapshot(clone);
    const first = await prepare();
    expect(first).toMatchObject({ status: "installed", file: depsFile() });
    expect(first.dirs).toEqual([
      { package: ".", path: join(worktree, "node_modules") },
      {
        package: "packages/b",
        path: join(worktree, "packages/b/node_modules"),
      },
    ]);
    expect(existsSync(join(worktree, "node_modules/dep/package.json"))).toBe(
      true,
    );
    expect(existsSync(join(worktree, "ROOT_SCRIPT_RAN"))).toBe(false);
    expect(snapshot(worktree).join("\n")).not.toContain("DEP_SCRIPT_RAN:");
    expect(readFileSync(depsFile(), "utf8")).toStartWith(
      "# status: installed\n",
    );

    expect((await prepare()).status).toBe("installed");

    const cleaned = await prepare({ mode: "cleanup" });
    expect(cleaned.dirs).toHaveLength(2);
    expect(existsSync(join(worktree, "node_modules"))).toBe(false);
    expect(existsSync(join(worktree, "packages/b/node_modules"))).toBe(false);
    expect(snapshot(clone)).toEqual(before);
  });

  it("removes a partial install and restores the lockfile on failure", async () => {
    const lock = readFileSync(join(worktree, "bun.lock"), "utf8");
    const result = await prepare({}, async (_cmd, cwd) => {
      write(cwd, { "node_modules/half/f": "x", "bun.lock": "rewritten" });
      return { code: 1, timedOut: false };
    });
    expect(result).toMatchObject({ status: "unavailable", dirs: [] });
    expect(existsSync(join(worktree, "node_modules"))).toBe(false);
    expect(readFileSync(join(worktree, "bun.lock"), "utf8")).toBe(lock);
    expect(readFileSync(depsFile(), "utf8")).toStartWith(
      "# status: unavailable\n# reason: ",
    );
  });

  it("never installs into the main clone", async () => {
    const { calls, install } = spy();
    const result = await prepare({ worktree: clone }, install);
    expect(result.status).toBe("unavailable");
    expect(calls).toEqual([]);
  });

  it("kills an install that exceeds the time limit", async () => {
    const result = await realInstall(
      ["sh", "-c", "sleep 30 & wait"],
      tmp,
      { PATH: process.env.PATH ?? "" },
      50,
    );
    expect(result.timedOut).toBe(true);
  });
});

describe("reuse of the main clone", () => {
  it("points at the clone's directories and leaves them alone", async () => {
    bunInstall(clone);
    const before = snapshot(clone);
    const { calls, install } = spy();
    const result = await prepare({}, install);
    expect(result.status).toBe("reused");
    expect(result.dirs.map((d) => d.path)).toEqual([
      join(clone, "node_modules"),
      join(clone, "packages/b/node_modules"),
    ]);
    expect((await prepare({ mode: "cleanup" })).dirs).toEqual([]);
    expect(calls).toEqual([]);
    expect(snapshot(clone)).toEqual(before);
  });
});

describe("guards", () => {
  const blocked = async (change: () => void) => {
    change();
    commit(worktree);
    const { calls, install } = spy();
    const result = await prepare({}, install);
    expect(calls).toEqual([]);
    expect(result.status).toBe("unavailable");
    return result.reason;
  };
  const manifest = (extra: object) => () => {
    const path = join(worktree, "package.json");
    const current = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...current, ...extra }));
  };

  it("blocks added registry config", async () => {
    expect(
      await blocked(() => write(worktree, { ".npmrc": "registry=x" })),
    ).toContain(".npmrc");
  });

  it("blocks a changed packageManager field", async () => {
    expect(await blocked(manifest({ packageManager: "bun@9.9.9" }))).toContain(
      "packageManager",
    );
  });

  it("blocks a new git source in the lockfile", async () => {
    expect(
      await blocked(() => {
        const path = join(worktree, "bun.lock");
        writeFileSync(
          path,
          readFileSync(path, "utf8").replace(
            '"packages": {',
            '"packages": {\n    "g": ["g@git+https://h.invalid/o/g#1", {}, "g"],',
          ),
        );
      }),
    ).toContain("git source");
  });

  it("blocks a tracked symlink and a file: spec leaving the worktree", async () => {
    expect(
      await blocked(() => symlinkSync(tmp, join(worktree, "out"))),
    ).toContain("symlink");
    rmSync(join(worktree, "out"));
    expect(
      await blocked(manifest({ devDependencies: { x: "file:../clone" } })),
    ).toContain("outside");
  });

  it("blocks a node_modules it did not create", async () => {
    write(worktree, { "packages/a/node_modules/x/f": "x" });
    expect(await blocked(() => {})).toContain("node_modules");
    // Cleanup leaves what it did not install.
    await prepare({ mode: "cleanup" });
    expect(existsSync(join(worktree, "packages/a/node_modules/x/f"))).toBe(
      true,
    );
  });
});

describe("no lockfile", () => {
  it("reports none and removes a stale file", async () => {
    write(tmp, { "state/reviews/pr_7_dependencies.txt": "# status: reused\n" });
    rmSync(join(worktree, "bun.lock"));
    const { calls, install } = spy();
    expect(await prepare({}, install)).toMatchObject({
      status: "none",
      dirs: [],
      file: null,
    });
    expect(existsSync(depsFile())).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("unexpected errors", () => {
  it("returns unavailable instead of throwing", async () => {
    expect(await prepare({ worktree: join(tmp, "missing") })).toMatchObject({
      status: "unavailable",
      dirs: [],
    });
  });
});
