import { describe, expect, it } from "bun:test";
import {
  buildInstallEnv,
  dependencySpecs,
  escapingSpec,
  findNewSource,
  followPath,
  formatDependencyFile,
  type Io,
  installCommand,
  isConfigPath,
  matchWorkspaces,
  parseCliInput,
  parseLock,
  pickLockfile,
  verifyInstall,
} from "./prepare-review-dependencies";

/** In-memory tree: files by absolute path, symlinks as `-> target`. */
function memoryIo(files: Record<string, string>): Io {
  const paths = Object.keys(files);
  const under = (p: string) => paths.filter((f) => f.startsWith(`${p}/`));
  const isLink = (p: string) => files[p]?.startsWith("-> ") ?? false;
  const resolve = (p: string): string => {
    const parts = p.split("/").slice(1);
    let cur = "";
    for (const part of parts) {
      cur = `${cur}/${part}`;
      if (isLink(cur)) cur = followPath("/", cur, io);
    }
    return cur;
  };
  const io: Io = {
    read: (p) => files[resolve(p)] ?? null,
    list: (p) => [
      ...new Set(
        under(resolve(p)).map(
          (f) => f.slice(resolve(p).length + 1).split("/")[0],
        ),
      ),
    ],
    kind: (p) => {
      if (isLink(p)) return "symlink";
      if (p in files) return "file";
      return under(p).length > 0 ? "dir" : null;
    },
    readlink: (p) => files[p].slice(3),
    write: () => {},
    remove: () => {},
    mkdir: () => {},
    tempDir: () => "/tmp/x",
  };
  return io;
}

const pkg = (name: string, version: string) =>
  JSON.stringify({ name, version });

describe("parseCliInput", () => {
  it("accepts prepare and cleanup, and rejects bad input", () => {
    const ok = { mode: "cleanup", pr: 3, worktree: "/w", base: "main" };
    expect(parseCliInput(JSON.stringify(ok))).toMatchObject(ok);
    expect(parseCliInput('{"pr":3,"worktree":"/w","base":"main"}').mode).toBe(
      "prepare",
    );
    for (const bad of [
      { pr: "3", worktree: "/w", base: "main" },
      { pr: 3, worktree: "rel", base: "main" },
      { pr: 3, worktree: "/w" },
      { pr: 3, worktree: "/w", base: "main", mode: "other" },
      { pr: 3, worktree: "/w", base: "main", timeoutMs: -1 },
    ])
      expect(() => parseCliInput(JSON.stringify(bad))).toThrow();
  });
});

describe("pickLockfile", () => {
  const has =
    (...names: string[]) =>
    (n: string) =>
      names.includes(n);

  it("returns null without a recognized lockfile", () => {
    expect(pickLockfile(has("Cargo.lock"), undefined)).toBeNull();
  });

  it("prefers the packageManager field, else a fixed order", () => {
    const present = has("bun.lock", "yarn.lock", "package-lock.json");
    expect(pickLockfile(present, undefined)).toBe("bun.lock");
    expect(pickLockfile(present, "yarn@4.0.0")).toBe("yarn.lock");
    expect(pickLockfile(present, "npm@11.0.0")).toBe("package-lock.json");
    expect(pickLockfile(present, "pnpm@9.0.0")).toBe("bun.lock");
    expect(
      pickLockfile(has("package-lock.json", "npm-shrinkwrap.json"), undefined),
    ).toBe("npm-shrinkwrap.json");
  });
});

describe("installCommand", () => {
  it("uses a frozen, script-free command for each package manager", () => {
    expect(installCommand("bun.lock", "")).toEqual([
      process.execPath,
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
    ]);
    expect(installCommand("package-lock.json", "")).toEqual([
      "npm",
      "ci",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ]);
    expect(installCommand("pnpm-lock.yaml", "")).toEqual([
      "pnpm",
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--ignore-pnpmfile",
    ]);
    expect(installCommand("yarn.lock", "# yarn lockfile v1\n")).toEqual([
      "yarn",
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
    ]);
    expect(installCommand("yarn.lock", "__metadata:\n  version: 8\n")).toEqual([
      "yarn",
      "install",
      "--immutable",
      "--mode=skip-build",
    ]);
  });
});

describe("buildInstallEnv", () => {
  const env = buildInstallEnv(
    {
      PATH: "/usr/bin:bin:/work/tree/node_modules/.bin:.:/opt/bin",
      HOME: "/home/x",
      GH_TOKEN: "secret",
      ANTHROPIC_API_KEY: "secret",
      NPM_TOKEN: "secret",
      BUN_INSTALL_CACHE_DIR: "/shared/bun",
      npm_config_cache: "/shared/npm",
      npm_config_store_dir: "/shared/pnpm",
      npm_config_registry: "https://registry.invalid",
      HTTPS_PROXY: "http://proxy:1",
      no_proxy: "localhost",
      NODE_EXTRA_CA_CERTS: "/ca.pem",
      MISE_DATA_DIR: "/mise",
      LANG: "C.UTF-8",
    },
    "/tmp/t",
    "/work/tree",
  );

  it("passes only the allowlisted variables", () => {
    expect(env).toMatchObject({
      HTTPS_PROXY: "http://proxy:1",
      no_proxy: "localhost",
      NODE_EXTRA_CA_CERTS: "/ca.pem",
      MISE_DATA_DIR: "/mise",
      LANG: "C.UTF-8",
      CI: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_SSH_COMMAND: "false",
      YARN_IGNORE_PATH: "1",
      MISE_AUTO_INSTALL: "0",
    });
    for (const k of [
      "GH_TOKEN",
      "ANTHROPIC_API_KEY",
      "NPM_TOKEN",
      "npm_config_registry",
    ])
      expect(env[k]).toBeUndefined();
  });

  it("points HOME and every cache at the throwaway directory", () => {
    for (const k of [
      "HOME",
      "TMPDIR",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "XDG_DATA_HOME",
      "XDG_STATE_HOME",
      "BUN_INSTALL_CACHE_DIR",
      "npm_config_cache",
      "npm_config_store_dir",
      "YARN_CACHE_FOLDER",
    ])
      expect(env[k]).toStartWith("/tmp/t/");
  });

  it("keeps only absolute PATH entries outside the worktree", () => {
    expect(env.PATH).toBe("/usr/bin:/opt/bin");
  });
});

describe("isConfigPath", () => {
  it("matches package manager, registry and env config", () => {
    for (const p of [
      ".npmrc",
      "a/b/.NPMRC",
      "bunfig.toml",
      ".bunfig.toml",
      ".yarnrc",
      "x/.yarnrc.yml",
      ".pnpmfile.cjs",
      ".pnpmfile.mjs",
      "pnpmfile.js",
      "pnpm-workspace.yaml",
      "mise.toml",
      ".mise.toml",
      ".tool-versions",
      ".env",
      ".env.local",
      ".env.production.local",
      ".env.test",
      ".yarn/releases/y.cjs",
      "a/.mise/config.toml",
    ])
      expect(isConfigPath(p)).toBe(true);
  });

  it("ignores ordinary files", () => {
    for (const p of [
      "package.json",
      "src/env.ts",
      ".env.example",
      "docs/npmrc.md",
      "yarn/index.ts",
    ])
      expect(isConfigPath(p)).toBe(false);
  });
});

describe("parseLock and findNewSource", () => {
  const bun = (packages: Record<string, unknown[]>) =>
    `{ "lockfileVersion": 1, "workspaces": { "": { "name": "r", }, "packages/a": { "name": "a" }, }, "packages": ${JSON.stringify(packages)}, }`;
  const sources = (name: string, text: string) => parseLock(name, text).sources;

  it("reads bun specs, registry strings, workspaces and local paths", () => {
    const parsed = parseLock(
      "bun.lock",
      bun({
        x: ["x@1.0.0", "", {}, "sha512-x"],
        y: ["y@1.0.0", "https://r.example/y.tgz", {}, "sha512-y"],
        g: ["g@git+https://h.example/o/g#abc", {}, "g"],
        v: ["v@file:vendor/v", {}],
      }),
    );
    expect(parsed.sources).toContain("https://r.example/y.tgz");
    expect(parsed.sources).toContain("git+https://h.example/o/g#abc");
    expect(parsed.workspaces).toEqual(["packages/a"]);
    expect(parsed.localPaths).toEqual(["vendor/v"]);
  });

  it("reads npm resolved values only, and link targets as paths", () => {
    const parsed = parseLock(
      "package-lock.json",
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { funding: "https://fund.invalid" },
          "node_modules/x": {
            resolved: "https://registry.npmjs.org/x.tgz",
            funding: { url: "https://fund.invalid" },
          },
          "node_modules/l": { resolved: "../outside", link: true },
        },
      }),
    );
    expect(parsed.sources).toEqual(["https://registry.npmjs.org/x.tgz"]);
    expect(parsed.localPaths).toEqual(["../outside"]);
  });

  it("reads pnpm tarball, repo and URL keys but not deprecation text", () => {
    const got = sources(
      "pnpm-lock.yaml",
      [
        "lockfileVersion: '9.0'",
        "packages:",
        "  x@1.0.0:",
        "    deprecated: see https://dep.invalid/a",
        "    resolution: {integrity: sha, tarball: https://t.example/x.tgz}",
        "  y@git+https://h.example/o/y#abc:",
        "    resolution: {type: git, repo: git@h.example:o/z.git, commit: abc}",
        "  z@1.0.0:",
        "    deprecated: >-",
        "      moved to https://dep.invalid/b",
        "",
      ].join("\n"),
    );
    expect(got).toEqual([
      "https://t.example/x.tgz",
      "git+https://h.example/o/y#abc:",
      "git@h.example:o/z.git",
    ]);
  });

  it("reads yarn resolved and resolution lines", () => {
    expect(
      sources(
        "yarn.lock",
        '# yarn lockfile v1\n\nx@1:\n  resolved "https://registry.yarnpkg.com/x.tgz#aa"\n',
      ),
    ).toEqual(["https://registry.yarnpkg.com/x.tgz#aa"]);
    expect(
      sources(
        "yarn.lock",
        [
          "__metadata:",
          '  resolution: "@s/x@https://h.example/x.tgz"',
          '  resolution: "y@npm:1.0.0::__archiveUrl=https%3A%2F%2Fa.example%2Fy.tgz"',
        ].join("\n"),
      ),
    ).toEqual(["https://h.example/x.tgz", "https://a.example/y.tgz"]);
  });

  it("throws for a lockfile it cannot parse", () => {
    for (const name of [
      "bun.lock",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
    ])
      expect(() => parseLock(name, "not a lockfile {")).toThrow();
  });

  it("allows known sources, base hosts and the default registries", () => {
    const base = ["https://private.example/a.tgz", "git+https://h/o/r#1"];
    expect(
      findNewSource(base, [
        "git+https://h/o/r#1",
        "https://private.example/b.tgz",
        "https://registry.npmjs.org/c.tgz",
        "https://registry.yarnpkg.com/d.tgz",
        "1.0.0",
        "",
      ]),
    ).toBeNull();
  });

  it("flags any new git source, even on a known host", () => {
    for (const s of [
      "git+ssh://git@github.com/o/r.git#1",
      "git://h/o/r",
      "ssh://h/o/r",
      "git@h:o/r",
      "github:o/r#1",
      "https://h/o/r.git#1",
      "https://codeload.github.com/o/r/tar.gz/1",
    ])
      expect(findNewSource(["https://h/a.tgz"], [s])).toContain("git source");
  });

  it("flags a new download host without echoing credentials", () => {
    const reason = findNewSource(
      [],
      ["https://user:hunter2@new.example/a.tgz"],
    );
    expect(reason).toContain("new.example");
    expect(reason).not.toContain("hunter2");
  });
});

describe("package.json specs and paths", () => {
  const io = memoryIo({
    "/w/link-out": "-> /etc",
    "/w/link-in": "-> pkg",
    "/w/chain": "-> link-out",
    "/w/pkg/f": "x",
  });

  it("collects dependency specs including nested overrides", () => {
    expect(
      dependencySpecs({
        dependencies: { a: "1" },
        devDependencies: { b: "2" },
        overrides: { c: { d: "3" } },
        resolutions: { e: "4" },
        pnpm: { overrides: { f: "5" } },
        scripts: { build: "no" },
      }),
    ).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("detects specs that leave the worktree", () => {
    for (const s of [
      "file:../..",
      "link:/etc",
      "portal:../../x",
      "../../x",
      "/abs",
      "~/x",
      "file:../link-out",
      "file:../chain/passwd",
      "file:///etc",
      "workspace:../..",
    ])
      expect(escapingSpec("/w", "/w/pkg", s, io)).toBe(true);
  });

  it("accepts ranges and paths inside the worktree", () => {
    for (const s of [
      "^1.0.0",
      "~1.2.3",
      "workspace:*",
      "workspace:~",
      "file:../pkg",
      "file:./x",
      "file:../link-in",
      "npm:@s/x@1",
      "github:o/r",
    ])
      expect(escapingSpec("/w", "/w/pkg", s, io)).toBe(false);
  });

  it("matches workspace patterns, honoring negation", () => {
    expect(
      matchWorkspaces(
        ["./packages/*", "tools/cli/", "!packages/skip"],
        ["packages/a", "packages/skip", "tools/cli", "site", ""],
      ),
    ).toEqual(["packages/a", "tools/cli"]);
  });
});

describe("verifyInstall (bun)", () => {
  const lock = JSON.stringify({
    lockfileVersion: 1,
    workspaces: {
      "": { name: "r", dependencies: { "@s/x": "^1" } },
      "packages/a": {
        name: "a",
        dependencies: { y: "^2", a2: "workspace:*" },
        peerDependencies: { opt: "*" },
        optionalPeers: ["opt"],
      },
    },
    packages: {
      "@s/x": ["@s/x@1.0.0", "", {}, "h"],
      y: ["y@1.0.0", "", {}, "h"],
      "a/y": ["y@2.0.0", "", {}, "h"],
      a2: ["a2@workspace:packages/a2"],
      win: ["win@1.0.0", "", { os: "win32" }, "h"],
      host: ["host@1.0.0", "", {}, "h"],
      "host/inner": ["inner@1.0.0", "", { bundled: true }, "h"],
      "host/deeper": ["deeper@1.0.0", "", {}, "h"],
    },
  });
  const isolated = {
    "/c/node_modules/.bun/@s+x@1.0.0/node_modules/@s/x/package.json": pkg(
      "@s/x",
      "1.0.0",
    ),
    "/c/node_modules/.bun/y@1.0.0/f": "",
    "/c/node_modules/.bun/y@2.0.0+0123456789abcdef/f": "",
    "/c/node_modules/.bun/host@1.0.0/f": "",
    "/c/node_modules/@s/x/package.json": pkg("@s/x", "1.0.0"),
    "/c/packages/a/node_modules/y/package.json": pkg("y", "2.0.0"),
  };

  it("passes when the store holds everything and direct deps resolve", () => {
    expect(verifyInstall("bun.lock", lock, "/c", memoryIo(isolated))).toBe(
      true,
    );
  });

  it("fails when a registry package is missing from the store", () => {
    const { "/c/node_modules/.bun/y@1.0.0/f": _, ...rest } = isolated;
    expect(verifyInstall("bun.lock", lock, "/c", memoryIo(rest))).toBe(false);
  });

  it("fails on a stale direct link", () => {
    const stale = {
      ...isolated,
      "/c/packages/a/node_modules/y/package.json": pkg("y", "1.0.0"),
    };
    expect(verifyInstall("bun.lock", lock, "/c", memoryIo(stale))).toBe(false);
  });

  it("walks a hoisted tree, including scoped and nested packages", () => {
    const hoisted = {
      "/c/node_modules/@s/x/package.json": pkg("@s/x", "1.0.0"),
      "/c/node_modules/y/package.json": pkg("y", "1.0.0"),
      "/c/node_modules/host/package.json": pkg("host", "1.0.0"),
      "/c/packages/a/node_modules/y/package.json": pkg("y", "2.0.0"),
    };
    expect(verifyInstall("bun.lock", lock, "/c", memoryIo(hoisted))).toBe(true);
    const { "/c/node_modules/host/package.json": _, ...rest } = hoisted;
    expect(verifyInstall("bun.lock", lock, "/c", memoryIo(rest))).toBe(false);
  });
});

describe("verifyInstall (other managers)", () => {
  const npmLock = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": {},
      "packages/a": {},
      "node_modules/a": { resolved: "packages/a", link: true },
      "node_modules/x": { version: "1.0.0" },
      "node_modules/o": { version: "1.0.0", optional: true },
    },
  });
  const installed = (version: string) => ({
    "/c/node_modules/.package-lock.json": JSON.stringify({
      packages: { "node_modules/x": { version } },
    }),
  });

  it("compares npm's installed record with the lockfile", () => {
    const check = (files: Record<string, string>) =>
      verifyInstall("package-lock.json", npmLock, "/c", memoryIo(files));
    expect(check(installed("1.0.0"))).toBe(true);
    expect(check(installed("0.9.0"))).toBe(false);
    expect(check({})).toBe(false);
  });

  it("requires pnpm's installed lockfile to be identical", () => {
    const text = "lockfileVersion: '9.0'\n";
    const at = "/c/node_modules/.pnpm/lock.yaml";
    expect(
      verifyInstall("pnpm-lock.yaml", text, "/c", memoryIo({ [at]: text })),
    ).toBe(true);
    expect(
      verifyInstall("pnpm-lock.yaml", text, "/c", memoryIo({ [at]: "x" })),
    ).toBe(false);
  });

  it("never proves a yarn or binary bun install", () => {
    for (const name of ["yarn.lock", "bun.lockb"])
      expect(
        verifyInstall(name, "# yarn lockfile v1\n", "/c", memoryIo({})),
      ).toBe(false);
  });
});

describe("formatDependencyFile", () => {
  it("writes status, reason and one tab separated line per directory", () => {
    expect(
      formatDependencyFile({
        status: "installed",
        reason: "ok",
        dirs: [
          { package: ".", path: "/w/node_modules" },
          { package: "packages/a", path: "/w/packages/a/node_modules" },
        ],
      }),
    ).toBe(
      "# status: installed\n# reason: ok\n.\t/w/node_modules\npackages/a\t/w/packages/a/node_modules\n",
    );
    expect(
      formatDependencyFile({ status: "unavailable", reason: "", dirs: [] }),
    ).toBe("# status: unavailable\n");
  });
});
