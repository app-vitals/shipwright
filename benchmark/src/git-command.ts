/**
 * How the benchmark calls git: a clean environment built from nothing, no
 * credentials, no hooks, and only the https and file transports. The builder is
 * pure and the runner is injected, as in scripts/command-runner.ts.
 */

export interface GitCommand {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  stdin?: Uint8Array;
}

export interface GitResult {
  exitCode: number;
  stdout: Uint8Array;
  stderr: string;
}

export type GitRunner = (command: GitCommand) => Promise<GitResult>;

const CONFIG = [
  "credential.helper=",
  "core.hooksPath=/dev/null",
  "core.attributesFile=/dev/null",
  "core.excludesFile=/dev/null",
  "core.fsmonitor=false",
  "core.logAllRefUpdates=false",
  "core.autocrlf=false",
  "core.protectHFS=true",
  "core.protectNTFS=true",
  "gc.auto=0",
  "maintenance.auto=false",
  "protocol.allow=never",
  "protocol.https.allow=always",
  "protocol.file.allow=always",
].flatMap((value) => ["-c", value]);

/** Fixed, so that the same trees always give the same commit ids. */
const IDENTITY = {
  NAME: "Benchmark",
  EMAIL: "benchmark@example.com",
  DATE: "@946684800 +0000",
};

export function gitCommand(
  args: string[],
  options: {
    cwd: string;
    /** An empty folder: no ~/.netrc or user config to read. */
    home: string;
    path: string;
    stdin?: Uint8Array;
    indexFile?: string;
  },
): GitCommand {
  const identity = Object.fromEntries(
    ["AUTHOR", "COMMITTER"].flatMap((role) =>
      Object.entries(IDENTITY).map(([key, v]) => [`GIT_${role}_${key}`, v]),
    ),
  );
  return {
    argv: ["git", "--literal-pathspecs", ...CONFIG, ...args],
    cwd: options.cwd,
    env: {
      PATH: options.path,
      HOME: options.home,
      XDG_CONFIG_HOME: options.home,
      LC_ALL: "C",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "https:file",
      ...identity,
      ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}),
    },
    ...(options.stdin ? { stdin: options.stdin } : {}),
  };
}

export const spawnGit: GitRunner = async ({ argv, cwd, env, stdin }) => {
  const child = Bun.spawn(argv, {
    cwd,
    env,
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout: new Uint8Array(stdout), stderr };
};
