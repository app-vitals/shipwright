#!/usr/bin/env bun
// Gives PR reviewers installed dependency sources and writes where they are to
// state/reviews/pr_{pr}_dependencies.txt.
//
// The main clone's node_modules are reused (read only) when its lockfile is
// identical to the PR's and the installed packages are verified against it.
// Otherwise the PR lockfile is installed in the review worktree: frozen, no
// lifecycle scripts, time limited, with an allowlisted environment. The PR is
// untrusted, so nothing is installed when it changes package manager config,
// adds a remote source, reaches outside the worktree or brings its own
// node_modules.
//
// The script always exits 0 and prints one JSON object
// {status: reused|installed|unavailable|none, reason, dirs, file}.
//
// File format: `# status: <status>`, `# reason: <text>` when present, then one
// `<package dir or .>\t<absolute node_modules path>` line per directory.
//
// CLI (JSON arg or stdin):
//   bun run prepare-review-dependencies.ts '{"mode":"prepare","pr":12,"worktree":"/abs","base":"main"}'
//   mode "cleanup" removes only the directories this script installed.
// Optional input: "workspaceRoot" (else $WORKSPACE_ROOT), "timeoutMs".
//
// Standalone: no @app-vitals imports, so the plugin stays installable from the
// plugin cache.

import { spawn } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { type GitRunner, realGit } from "./prepare-review-siblings";

// ─── Types ────────────────────────────────────────────────────────────────────

export type Status = "reused" | "installed" | "unavailable" | "none";

export interface DependencyDir {
  /** Package directory relative to the repo root, or ".". */
  package: string;
  /** Absolute path of its node_modules. */
  path: string;
}

export interface Outcome {
  status: Status;
  reason: string;
  dirs: DependencyDir[];
}

export interface Result extends Outcome {
  file: string | null;
}

export interface Io {
  read: (path: string) => string | null;
  /** Entry names; empty when the path is not a directory. */
  list: (path: string) => string[];
  /** lstat kind; null when absent. */
  kind: (path: string) => "file" | "dir" | "symlink" | null;
  readlink: (path: string) => string;
  /** Creates parent directories. */
  write: (path: string, content: string) => void;
  remove: (path: string) => void;
  mkdir: (path: string) => void;
  tempDir: () => string;
}

export type Installer = (
  cmd: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
) => Promise<{ code: number; timedOut: boolean }>;

export interface Deps {
  env: Record<string, string | undefined>;
  git: GitRunner;
  io: Io;
  install: Installer;
}

export interface CliInput {
  mode: "prepare" | "cleanup";
  pr: number;
  worktree: string;
  base: string;
  workspaceRoot?: string;
  timeoutMs?: number;
}

export interface ParsedLock {
  /** Version specs and download URLs named by the lockfile. */
  sources: string[];
  /** Workspace dirs; null when they come from package.json instead. */
  workspaces: string[] | null;
  /** Local dependency paths, relative to the repo root. */
  localPaths: string[];
}

const DEFAULT_TIMEOUT_MS = 180_000;

// ─── Input and paths ──────────────────────────────────────────────────────────

export function parseCliInput(raw: string): CliInput {
  const p = JSON.parse(raw);
  const mode = p?.mode ?? "prepare";
  if (mode !== "prepare" && mode !== "cleanup")
    throw new Error('"mode" must be "prepare" or "cleanup"');
  if (
    !Number.isInteger(p?.pr) ||
    typeof p.worktree !== "string" ||
    !isAbsolute(p.worktree) ||
    typeof p.base !== "string"
  )
    throw new Error('Input needs integer "pr", absolute "worktree" and "base"');
  if (
    p.timeoutMs !== undefined &&
    !(Number.isInteger(p.timeoutMs) && p.timeoutMs > 0)
  )
    throw new Error('"timeoutMs" must be a positive integer');
  return { ...p, mode };
}

const isInside = (path: string, root: string) =>
  path === root || path.startsWith(`${root}/`);

/** Where `to` (from directory `from`) really lands, dangling links included. */
export function followPath(
  from: string,
  to: string,
  io: Pick<Io, "kind" | "readlink">,
  depth = 0,
): string {
  let cur = isAbsolute(to) ? "/" : from;
  for (const part of to.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, part);
    if (io.kind(next) !== "symlink") {
      cur = next;
      continue;
    }
    if (depth >= 40) return "/";
    cur = followPath(cur, io.readlink(next), io, depth + 1);
  }
  return cur;
}

// ─── Manifests ────────────────────────────────────────────────────────────────

const LOCKFILES = {
  "bun.lock": "bun",
  "bun.lockb": "bun",
  "pnpm-lock.yaml": "pnpm",
  "yarn.lock": "yarn",
  "npm-shrinkwrap.json": "npm",
  "package-lock.json": "npm",
};

/** The root lockfile, preferring the one `packageManager` names. */
export function pickLockfile(
  present: (name: string) => boolean,
  packageManager: unknown,
): string | null {
  const found = Object.entries(LOCKFILES).filter(([name]) => present(name));
  const named = String(packageManager ?? "").split("@")[0];
  return (found.find(([, m]) => m === named) ?? found[0])?.[0] ?? null;
}

// biome-ignore lint/suspicious/noExplicitAny: untyped JSON from the repo
type Json = any;

/** JSON with comments and trailing commas, as bun accepts it. */
function parseJsonc(text: string): Json {
  const strings = '("(?:\\\\.|[^"\\\\])*")';
  const strip = (input: string, pattern: string) =>
    input.replace(
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- both pattern parts are string literals in parseJsonc; the file text is only the input being matched
      new RegExp(`${strings}|${pattern}`, "g"),
      (_m, str) => str ?? "",
    );
  const bare = strip(text, "//[^\\n]*|/\\*[\\s\\S]*?\\*/");
  return JSON.parse(strip(bare, ",(?=\\s*[}\\]])"));
}

function readJson(io: Io, path: string): Json {
  const text = io.read(path);
  return text === null ? null : JSON.parse(text);
}

const leaves = (v: Json): string[] => {
  if (typeof v === "string") return [v];
  return v && typeof v === "object" ? Object.values(v).flatMap(leaves) : [];
};

const DEP_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

/** Every dependency spec a package.json declares, overrides included. */
export function dependencySpecs(pkg: Json): string[] {
  return leaves([
    ...DEP_FIELDS.map((f) => pkg?.[f]),
    pkg?.overrides,
    pkg?.resolutions,
    pkg?.pnpm?.overrides,
    pkg?.catalog,
    pkg?.catalogs,
    pkg?.workspaces?.catalog,
    pkg?.workspaces?.catalogs,
  ]);
}

const patchPaths = (pkg: Json) =>
  leaves([pkg?.patchedDependencies, pkg?.pnpm?.patchedDependencies]);

const workspacePatterns = (pkg: Json): string[] =>
  leaves(pkg?.workspaces?.packages ?? pkg?.workspaces ?? []);

/** Does a package.json spec in `dir` point outside `root`? */
export function escapingSpec(
  root: string,
  dir: string,
  spec: string,
  io: Pick<Io, "kind" | "readlink">,
): boolean {
  const m = /^(file|link|portal|workspace):(.*)$/s.exec(spec);
  const path = m ? m[2] : spec;
  const isPath =
    /^(\.{1,2}(\/|$)|\/|~\/)/.test(path) ||
    (m !== null && m[1] !== "workspace");
  if (!isPath) return false;
  return path.startsWith("~/") || !isInside(followPath(dir, path, io), root);
}

/** Tracked package dirs matched by the workspace patterns. */
export function matchWorkspaces(
  patterns: string[],
  packageDirs: string[],
): string[] {
  const clean = (p: string) => p.replace(/^\.\//, "").replace(/\/+$/, "");
  const globs = (negated: boolean) =>
    patterns
      .filter((p) => p.startsWith("!") === negated)
      .map((p) => new Bun.Glob(clean(p.replace(/^!/, ""))));
  const [include, exclude] = [globs(false), globs(true)];
  return packageDirs.filter(
    (d) =>
      d !== "" &&
      include.some((g) => g.match(d)) &&
      !exclude.some((g) => g.match(d)),
  );
}

// ─── Lockfiles ────────────────────────────────────────────────────────────────

const parseBunLock = (text: string): Json => {
  const lock = parseJsonc(text);
  if (!lock?.workspaces) throw new Error("not a bun.lock");
  return lock;
};

/** `name@version` → [name, version]; the name may be scoped. */
const splitSpec = (spec: string): [string, string] => {
  const at = spec.indexOf("@", 1);
  return [spec.slice(0, at), spec.slice(at + 1)];
};

const REMOTE_TOKEN =
  /(?:git\+|git@|(?:https?|git|ssh):\/\/|(?:github|gitlab|bitbucket|gist):)[^\s'",}]+/g;

function pnpmSources(text: string): string[] {
  const out: string[] = [];
  let skipIndent: number | null = null;
  for (const line of text.split("\n")) {
    const indent = line.search(/\S/);
    if (skipIndent !== null && (indent === -1 || indent > skipIndent)) continue;
    // Deprecation notices quote URLs that nothing downloads.
    skipIndent = /^\s*deprecated:/.test(line) ? indent : null;
    if (skipIndent === null) out.push(...(line.match(REMOTE_TOKEN) ?? []));
  }
  return out;
}

function yarnSources(text: string): string[] {
  const out: string[] = [];
  for (const [, classic, berry] of text.matchAll(
    /^\s+(?:resolved "([^"]+)"|resolution: "?([^"\n]+)"?)/gm,
  )) {
    if (classic) out.push(classic);
    else {
      const version = splitSpec(berry)[1];
      const archive = /__archiveUrl=([^&"]+)/.exec(version)?.[1];
      out.push(archive ? decodeURIComponent(archive) : version);
    }
  }
  return out;
}

function npmEntries(lock: Json): Json[] {
  const tree = (deps: Json): Json[] =>
    Object.values<Json>(deps ?? {}).flatMap((d) => [
      { resolved: d.resolved ?? d.version },
      ...tree(d.dependencies),
    ]);
  return [
    ...Object.values<Json>(lock.packages ?? {}),
    ...tree(lock.lockfileVersion === 1 ? lock.dependencies : {}),
  ];
}

/** Throws when the lockfile cannot be parsed. */
export function parseLock(name: string, text: string): ParsedLock {
  if (name === "bun.lock") {
    const lock = parseBunLock(text);
    const entries = Object.values<Json[]>(lock.packages ?? {});
    const specs = entries.map((e) => splitSpec(e[0])[1]);
    return {
      sources: [
        ...specs,
        ...entries.map((e) => e[1]).filter((s) => typeof s === "string"),
      ],
      workspaces: Object.keys(lock.workspaces).filter((d) => d !== ""),
      localPaths: specs.flatMap(
        (s) => /^(?:file|link):(.*)$/.exec(s)?.[1] ?? [],
      ),
    };
  }
  if (name === "pnpm-lock.yaml") {
    if (!/^lockfileVersion:/m.test(text)) throw new Error("not a pnpm lock");
    const importers = /^importers:\n((?:(?: .*)?\n)+)/m.exec(text)?.[1] ?? "";
    return {
      sources: pnpmSources(text),
      workspaces: [
        ...importers.matchAll(/^ {2}(['"]?)([^ '"].*?)\1:(?: \{\})?$/gm),
      ]
        .map((m) => m[2])
        .filter((d) => d !== "."),
      localPaths: [],
    };
  }
  if (name === "yarn.lock") {
    if (!/^(# yarn lockfile v1|__metadata:)/m.test(text))
      throw new Error("not a yarn lock");
    return { sources: yarnSources(text), workspaces: null, localPaths: [] };
  }
  const lock = JSON.parse(text);
  if (!lock?.lockfileVersion) throw new Error("not an npm lockfile");
  const sources: string[] = [];
  const localPaths: string[] = [];
  for (const e of npmEntries(lock)) {
    if (typeof e.resolved !== "string") continue;
    const file = /^file:(.*)$/.exec(e.resolved)?.[1];
    if (e.link || file !== undefined) localPaths.push(file ?? e.resolved);
    else sources.push(e.resolved);
  }
  return { sources, workspaces: null, localPaths };
}

const DEFAULT_HOSTS = ["registry.npmjs.org", "registry.yarnpkg.com"];
const GIT_SOURCE =
  /^(git\+|git:|git@|ssh:|github:|gitlab:|bitbucket:|gist:)|^https?:\/\/codeload\.github\.com\/|^https?:.*(\.git([#?:]|$)|#commit=)/i;

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
};

/** Why `head` reaches a remote source that `base` did not, or null. */
export function findNewSource(base: string[], head: string[]): string | null {
  const known = new Set(base);
  const hosts = new Set([...DEFAULT_HOSTS, ...base.map(hostOf)]);
  for (const s of head) {
    if (known.has(s)) continue;
    if (GIT_SOURCE.test(s)) return "the PR adds a new git source";
    if (!/^https?:/i.test(s)) continue;
    const host = hostOf(s);
    if (host === null || !hosts.has(host))
      return `the PR adds a new download host (${host ?? "unreadable"})`;
  }
  return null;
}

/** package.json specs that name a remote source, GitHub shorthand included. */
const remoteSpecs = (pkg: Json) =>
  dependencySpecs(pkg).map((s) =>
    /^[\w-][\w.-]*\/[\w.-]+(#.*)?$/.test(s) ? `github:${s}` : s,
  );

// ─── Verifying the main clone ─────────────────────────────────────────────────

const packageAt = (io: Io, dir: string): Json => {
  try {
    return readJson(io, `${dir}/package.json`);
  } catch {
    return null;
  }
};

/** name@version of every package in a hoisted node_modules tree. */
function walkModules(io: Io, dir: string, out: Set<string>): Set<string> {
  for (const name of io.list(dir)) {
    if (name.startsWith(".")) continue;
    const at = `${dir}/${name}`;
    if (name.startsWith("@")) {
      walkModules(io, at, out);
      continue;
    }
    const pkg = packageAt(io, at);
    if (pkg) out.add(`${pkg.name}@${pkg.version}`);
    if (io.kind(at) === "dir") walkModules(io, `${at}/node_modules`, out);
  }
  return out;
}

function installedByBun(io: Io, root: string, workspaces: string[]) {
  const store = `${root}/node_modules/.bun`;
  if (io.kind(store) === "dir") {
    const names = io.list(store);
    const have = new Set([
      ...names,
      ...names.map((n) => n.replace(/\+[0-9a-f]{16}$/, "")),
    ]);
    return (name: string, version: string) =>
      have.has(`${name.replaceAll("/", "+")}@${version}`);
  }
  const have = new Set<string>();
  for (const dir of ["", ...workspaces])
    walkModules(io, join(root, dir, "node_modules"), have);
  return (name: string, version: string) => have.has(`${name}@${version}`);
}

function verifyBun(text: string, root: string, io: Io): boolean {
  const lock = parseBunLock(text);
  const packages: Record<string, Json[]> = lock.packages ?? {};
  const meta = (e: Json[]): Json =>
    e.find((x) => x && typeof x === "object") ?? {};
  const registry = (e: Json[]) => !splitSpec(e[0])[1].includes(":");
  const restricted = (e: Json[]) => Boolean(meta(e).os || meta(e).cpu);

  // A package that bundles dependencies ships its whole subtree in its
  // tarball, so nothing below it is installed on its own.
  const parts = (key: string) => key.match(/(@[^/]+\/)?[^/]+/g) ?? [];
  const bundlers = new Set(
    Object.entries(packages)
      .filter(([, e]) => meta(e).bundled)
      .map(([key]) => parts(key).slice(0, -1).join("/")),
  );
  const bundled = (key: string, e: Json[]) =>
    meta(e).bundled ||
    parts(key)
      .slice(0, -1)
      .some((_, i, up) => bundlers.has(up.slice(0, i + 1).join("/")));

  const has = installedByBun(io, root, Object.keys(lock.workspaces));
  for (const [key, e] of Object.entries(packages)) {
    if (!registry(e) || restricted(e) || bundled(key, e)) continue;
    if (!has(...splitSpec(e[0]))) return false;
  }

  for (const [dir, ws] of Object.entries<Json>(lock.workspaces)) {
    for (const dep of DEP_FIELDS.flatMap((f) => Object.keys(ws[f] ?? {}))) {
      const optional = ws.optionalPeers?.includes(dep);
      const e = packages[`${ws.name}/${dep}`] ?? packages[dep];
      if (!e) {
        if (optional) continue;
        return false;
      }
      if (!registry(e)) continue;
      const found =
        packageAt(io, join(root, dir, "node_modules", dep)) ??
        packageAt(io, join(root, "node_modules", dep));
      if (!found) {
        if (optional || restricted(e)) continue;
        return false;
      }
      if (`${found.name}@${found.version}` !== e[0]) return false;
    }
  }
  return true;
}

function verifyNpm(text: string, root: string, io: Io): boolean {
  const installed = readJson(io, `${root}/node_modules/.package-lock.json`);
  const packages: Record<string, Json> = JSON.parse(text).packages ?? {};
  if (!installed?.packages) return false;
  return Object.entries(packages).every(([key, e]) => {
    if (!key.includes("node_modules/") || e.link) return true;
    const got = installed.packages[key];
    return got ? got.version === e.version : e.optional === true;
  });
}

/** Were the packages under `root` installed from this lockfile? */
export function verifyInstall(
  name: string,
  text: string,
  root: string,
  io: Io,
): boolean {
  try {
    if (name === "bun.lock") return verifyBun(text, root, io);
    if (name === "pnpm-lock.yaml")
      return io.read(`${root}/node_modules/.pnpm/lock.yaml`) === text;
    if (name === "yarn.lock" || name === "bun.lockb") return false;
    return verifyNpm(text, root, io);
  } catch {
    return false;
  }
}

// ─── Install command and environment ──────────────────────────────────────────

export function installCommand(name: string, text: string): string[] {
  const flags = ["--frozen-lockfile", "--ignore-scripts"];
  if (name === "bun.lock") return [process.execPath, "install", ...flags];
  if (name === "pnpm-lock.yaml")
    return ["pnpm", "install", ...flags, "--ignore-pnpmfile"];
  if (name === "yarn.lock")
    return /^__metadata:/m.test(text)
      ? ["yarn", "install", "--immutable", "--mode=skip-build"]
      : ["yarn", "install", ...flags];
  return ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"];
}

const PASSED_ENV = [
  "LANG",
  "LC_ALL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "MISE_DATA_DIR",
  "MISE_CACHE_DIR",
  "MISE_CONFIG_DIR",
];

/** Throwaway directories, one per variable, so no shared cache is touched. */
const THROWAWAY_ENV = [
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
];

/** The install child's whole environment: no parent tokens or credentials. */
export function buildInstallEnv(
  parent: Record<string, string | undefined>,
  tmp: string,
  worktree: string,
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: (parent.PATH ?? "")
      .split(":")
      .filter((p) => isAbsolute(p) && !isInside(normalize(p), worktree))
      .join(":"),
    YARN_ENABLE_GLOBAL_CACHE: "false",
    YARN_IGNORE_PATH: "1",
    YARN_NODE_LINKER: "node-modules",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: "false",
    MISE_AUTO_INSTALL: "0",
    CI: "1",
  };
  for (const name of PASSED_ENV) {
    const value = parent[name];
    if (value !== undefined) env[name] = value;
  }
  for (const name of THROWAWAY_ENV) env[name] = `${tmp}/${name.toLowerCase()}`;
  return env;
}

const CONFIG_FILE =
  /^(\.npmrc|\.?bunfig\.toml|\.yarnrc(\.yml)?|\.pnpmfile\.[cm]js|pnpmfile\.js|pnpm-workspace\.yaml|\.?mise(\.[\w-]+)*\.toml|\.tool-versions|\.env(\.(development|production|test))?(\.local)?)$/i;
const CONFIG_DIR = /(^|\/)(\.yarn|\.mise|\.config\/mise)\//i;

/** Package manager or registry config (bun also loads .env files). */
export const isConfigPath = (path: string): boolean =>
  CONFIG_DIR.test(path) || CONFIG_FILE.test(path.split("/").pop() ?? "");

export function formatDependencyFile(o: Outcome): string {
  return `${[
    `# status: ${o.status}`,
    ...(o.reason ? [`# reason: ${o.reason}`] : []),
    ...o.dirs.map((d) => `${d.package}\t${d.path}`),
  ].join("\n")}\n`;
}

// ─── Orchestration ────────────────────────────────────────────────────────────

interface Context {
  input: CliInput;
  /** Real path of the review worktree. */
  root: string;
  /** Real path of the main clone. */
  clone: string;
  /** Lists the node_modules paths this script may have created. */
  record: string;
  deps: Deps;
}

/** stdout of `git <args>` in the worktree, or null when it fails. */
async function tryGit(ctx: Pick<Context, "root" | "deps">, args: string[]) {
  const r = await ctx.deps.git(ctx.root, args, AbortSignal.timeout(30_000));
  return r.code === 0 ? r.stdout : null;
}

async function git(ctx: Pick<Context, "root" | "deps">, args: string[]) {
  const out = await tryGit(ctx, args);
  if (out === null) throw new Error(`git ${args[0]} failed`);
  return out;
}

const readRecord = ({ deps, record }: Context): string[] =>
  readJson(deps.io, record) ?? [];

/** Removes what an earlier run installed here; never anything tracked. */
async function removeInstalled(ctx: Context): Promise<DependencyDir[]> {
  const { root, clone, record, deps } = ctx;
  const { io } = deps;
  const recorded = readRecord(ctx);
  if (recorded.length === 0 || root === clone) return [];
  const elsewhere: string[] = [];
  const removed: DependencyDir[] = [];
  for (const path of recorded) {
    if (io.kind(path) !== "dir") continue;
    if (!isInside(path, root)) {
      elsewhere.push(path);
      continue;
    }
    if (!isInside(followPath("/", path, io), root)) continue;
    const rel = relative(root, path);
    const args = ["--literal-pathspecs", "ls-files", "--", rel];
    if ((await tryGit(ctx, args)) !== "") continue;
    io.remove(path);
    removed.push({ package: dirname(rel), path });
  }
  if (elsewhere.length > 0) io.write(record, JSON.stringify(elsewhere));
  else io.remove(record);
  return removed;
}

/** Why the PR must not be installed, or null. Spawns no package manager. */
async function findBlocker(
  ctx: Context,
  lockName: string,
  lock: ParsedLock,
  workspaces: string[],
): Promise<string | null> {
  const { root, input, deps } = ctx;
  const { io } = deps;
  const zList = async (args: string[]) =>
    (await git(ctx, args)).split("\0").filter(Boolean);
  const range = `origin/${input.base}...HEAD`;
  const changed = await zList([
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    range,
  ]);
  const config = changed.find(isConfigPath);
  if (config) {
    const what = CONFIG_DIR.test(config)
      ? "a config directory"
      : config.split("/").pop();
    return `the PR changes package manager or registry config (${what})`;
  }

  const mergeBase = (
    await git(ctx, ["merge-base", `origin/${input.base}`, "HEAD"])
  ).trim();
  const atBase = (path: string) =>
    tryGit(ctx, ["show", `${mergeBase}:${path}`]);
  const manager = (p: Json) =>
    JSON.stringify([p?.packageManager, p?.devEngines?.packageManager]);
  const baseSources: string[] = [];
  const headSources = [...lock.sources];
  for (const path of changed) {
    if (path.split("/").pop() !== "package.json") continue;
    const headText = io.read(join(root, path));
    const baseText = await atBase(path);
    const head = headText === null ? null : parseJsonc(headText);
    const base = baseText === null ? null : parseJsonc(baseText);
    if (manager(head) !== manager(base))
      return "the PR changes the packageManager field";
    headSources.push(...remoteSpecs(head));
    baseSources.push(...remoteSpecs(base));
  }
  const baseLock = await atBase(lockName);
  if (baseLock !== null) {
    try {
      baseSources.push(...parseLock(lockName, baseLock).sources);
    } catch {
      // An unreadable base lockfile vouches for nothing.
    }
  }
  const source = findNewSource(baseSources, headSources);
  if (source) return source;

  const outside = (from: string, to: string) =>
    !isInside(followPath(from, to, io), root);
  const patterns: string[] = [...(lock.workspaces ?? [])];
  for (const entry of await zList(["ls-files", "-s", "-z"])) {
    // The path is everything after the first tab; it may hold tabs itself.
    const tab = entry.indexOf("\t");
    const [info, path] = [entry.slice(0, tab), entry.slice(tab + 1)];
    if (info.startsWith("120000") && outside(root, path))
      return "a tracked symlink resolves outside the worktree";
    if (path.split("/").pop() !== "package.json") continue;
    const dir = dirname(path);
    let pkg: Json;
    try {
      pkg = parseJsonc(io.read(join(root, path)) ?? "null");
    } catch {
      // Only a manifest the install reads matters.
      if (dir === "." || workspaces.includes(dir))
        return "a package.json cannot be parsed";
      continue;
    }
    const from = join(root, dir);
    if (
      dependencySpecs(pkg).some((s) => escapingSpec(root, from, s, io)) ||
      patchPaths(pkg).some((p) => outside(from, p))
    )
      return "a package.json dependency path resolves outside the worktree";
    if (dir === ".") patterns.push(...workspacePatterns(pkg));
  }
  if (patterns.some((p) => /^!?\/|(^!?|\/)\.\.(\/|$)/.test(p)))
    return "a workspaces pattern points outside the worktree";
  const lockText = io.read(join(root, lockName)) ?? "";
  if (
    /(?<![\w+])(file|link|portal):\//.test(lockText) ||
    lock.localPaths.some((p) => outside(root, p))
  )
    return "the lockfile names a path outside the worktree";

  if (
    [".", ...workspaces].some(
      (dir) => io.kind(join(root, dir, "node_modules")) !== null,
    )
  )
    return "the worktree has a node_modules directory this script did not create";
  return null;
}

/** node_modules paths that exist under `base`, per package dir. */
const existingDirs = (io: Io, base: string, packages: string[]) =>
  packages
    .map((p) => ({ package: p, path: join(base, p, "node_modules") }))
    .filter((d) => io.kind(d.path) !== null);

const unavailable = (reason: string): Outcome => ({
  status: "unavailable",
  reason,
  dirs: [],
});

async function installInWorktree(
  ctx: Context,
  lockName: string,
  packages: string[],
): Promise<Outcome> {
  const { root, input, deps, record } = ctx;
  const { io } = deps;
  const lockPath = join(root, lockName);
  const text = io.read(lockPath) ?? "";
  const targets = packages.map((p) => join(root, p, "node_modules"));
  // Recorded before spawning, so a killed run can still be cleaned up.
  io.write(
    record,
    JSON.stringify([...new Set([...readRecord(ctx), ...targets])]),
  );
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const tmp = io.tempDir();
  let result: { code: number; timedOut: boolean };
  try {
    const env = buildInstallEnv(deps.env, tmp, root);
    io.mkdir(env.HOME);
    io.mkdir(env.TMPDIR);
    result = await deps.install(
      installCommand(lockName, text),
      root,
      env,
      timeoutMs,
    );
  } catch {
    result = { code: 1, timedOut: false };
  } finally {
    io.remove(tmp);
  }
  const rewritten = io.read(lockPath) !== text;
  if (rewritten) io.write(lockPath, text);
  let failure: string | null = null;
  if (result.timedOut) failure = `install timed out after ${timeoutMs} ms`;
  else if (result.code !== 0) failure = `install failed (exit ${result.code})`;
  else if (rewritten) failure = "the install rewrote the lockfile";
  const dirs = existingDirs(io, root, packages);
  if (!failure && dirs.length > 0)
    return {
      status: "installed",
      reason: "installed from the PR lockfile without lifecycle scripts",
      dirs,
    };
  for (const path of targets) io.remove(path);
  return unavailable(failure ?? "the install produced no node_modules");
}

async function prepare(ctx: Context): Promise<Outcome> {
  const { root, clone, deps } = ctx;
  const { io } = deps;
  await removeInstalled(ctx);
  let rootPkg: Json = null;
  try {
    rootPkg = parseJsonc(io.read(join(root, "package.json")) ?? "null");
  } catch {
    // Reported by findBlocker if it comes to an install.
  }
  const lockName = pickLockfile(
    (n) => io.kind(join(root, n)) !== null,
    rootPkg?.packageManager,
  );
  if (!lockName)
    return {
      status: "none",
      reason: "no recognized lockfile at the repo root",
      dirs: [],
    };
  if (lockName === "bun.lockb")
    return unavailable("bun.lockb is binary and cannot be inspected");
  const text = io.read(join(root, lockName)) ?? "";
  let lock: ParsedLock;
  try {
    lock = parseLock(lockName, text);
  } catch {
    return unavailable(`${lockName} cannot be parsed`);
  }

  const tracked = (await git(ctx, ["ls-files", "-z", "*package.json"]))
    .split("\0")
    .filter(Boolean)
    .map((p) => (dirname(p) === "." ? "" : dirname(p)));
  const workspaces = (
    lock.workspaces ?? matchWorkspaces(workspacePatterns(rootPkg), tracked)
  ).filter(
    // Control characters would break the line format of the output file.
    (d) => !/\p{Cc}|^\/|(^|\/)\.\.(\/|$)/u.test(d),
  );
  const packages = [".", ...workspaces];

  if (
    root !== clone &&
    io.read(join(clone, lockName)) === text &&
    verifyInstall(lockName, text, clone, io)
  ) {
    const dirs = existingDirs(io, clone, packages);
    if (dirs.length > 0)
      return {
        status: "reused",
        reason: "main clone packages verified against the same lockfile",
        dirs,
      };
  }
  if (root === clone)
    return unavailable("the worktree is the main clone; not installing there");
  const blocker = await findBlocker(ctx, lockName, lock, workspaces);
  if (blocker) return unavailable(`not installing: ${blocker}`);
  return installInWorktree(ctx, lockName, packages);
}

const failed = (e: unknown) =>
  unavailable(
    `dependency preparation failed: ${(e as Error).message}`
      .replace(/\s+/g, " ")
      .slice(0, 200),
  );

/** Runs one CLI invocation; never throws. */
export async function run(raw: string, deps: Deps): Promise<Result> {
  try {
    const input = parseCliInput(raw);
    const workspace = input.workspaceRoot || deps.env.WORKSPACE_ROOT;
    if (!workspace) throw new Error("WORKSPACE_ROOT is not set");
    const base = `${workspace}/state/reviews/pr_${input.pr}_dependencies`;
    const file = `${base}.txt`;
    const context = async (): Promise<Context> => {
      const root = followPath("/", input.worktree, deps.io);
      const common = await git({ root, deps }, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]);
      const clone = followPath("/", dirname(common.trim()), deps.io);
      return { input, root, clone, deps, record: `${base}_installed.json` };
    };
    if (input.mode === "cleanup") {
      const dirs = await removeInstalled(await context());
      return {
        status: "none",
        reason: `removed ${dirs.length} installed dependency directories`,
        dirs,
        file: null,
      };
    }
    const outcome = await context().then(prepare).catch(failed);
    if (outcome.status === "none") {
      deps.io.remove(file);
      return { ...outcome, file: null };
    }
    deps.io.write(file, formatDependencyFile(outcome));
    return { ...outcome, file };
  } catch (e) {
    return { ...failed(e), file: null };
  }
}

// ─── Real IO ──────────────────────────────────────────────────────────────────

const orElse = <T>(fn: () => T, fallback: T): T => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

export const realIo: Io = {
  read: (p) => orElse(() => readFileSync(p, "utf8"), null),
  list: (p) => orElse(() => readdirSync(p), []),
  kind: (p) =>
    orElse(() => {
      const s = lstatSync(p);
      if (s.isSymbolicLink()) return "symlink";
      return s.isDirectory() ? "dir" : "file";
    }, null),
  readlink: (p) => readlinkSync(p),
  write: (p, content) => {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  },
  remove: (p) => rmSync(p, { recursive: true, force: true }),
  mkdir: (p) => mkdirSync(p, { recursive: true }),
  tempDir: () => mkdtempSync(join(tmpdir(), "review-deps-")),
};

/** Runs the package manager; output is discarded and the whole group killed on timeout. */
export const realInstall: Installer = (cmd, cwd, env, timeoutMs) =>
  new Promise((resolve) => {
    let timedOut = false;
    const child = spawn(cmd[0], cmd.slice(1), {
      cwd,
      env,
      stdio: "ignore",
      detached: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-(child.pid as number), "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    const done = (code: number) => {
      clearTimeout(timer);
      resolve({ code, timedOut });
    };
    child.on("error", () => done(127));
    child.on("close", (code) => done(code ?? 1));
  });

if (import.meta.main) {
  const arg = process.argv[2];
  const result = await run(
    arg && arg.length > 0 ? arg : await Bun.stdin.text(),
    { env: process.env, git: realGit, io: realIo, install: realInstall },
  );
  console.log(JSON.stringify(result));
  process.exit(0);
}
