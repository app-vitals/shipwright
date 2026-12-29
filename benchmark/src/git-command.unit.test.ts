import { describe, expect, test } from "bun:test";
import { gitCommand } from "./git-command.ts";

const command = (extra: Partial<Parameters<typeof gitCommand>[1]> = {}) =>
  gitCommand(["fetch", "--", "https://example.com/r.git"], {
    cwd: "/scratch/repo",
    home: "/scratch/home",
    path: "/usr/bin",
    ...extra,
  });

/** The values given with `-c`, in order. */
const config = (argv: string[]) => argv.filter((_, i) => argv[i - 1] === "-c");

describe("gitCommand", () => {
  test("builds the environment from nothing but an allowlist", () => {
    expect(command().env).toEqual({
      PATH: "/usr/bin",
      HOME: "/scratch/home",
      XDG_CONFIG_HOME: "/scratch/home",
      LC_ALL: "C",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "https:file",
      GIT_AUTHOR_NAME: "Benchmark",
      GIT_AUTHOR_EMAIL: "benchmark@example.com",
      GIT_AUTHOR_DATE: "@946684800 +0000",
      GIT_COMMITTER_NAME: "Benchmark",
      GIT_COMMITTER_EMAIL: "benchmark@example.com",
      GIT_COMMITTER_DATE: "@946684800 +0000",
    });
  });

  test("turns off credentials, hooks and every protocol but https and file", () => {
    const values = config(command().argv);
    expect(values).toContain("credential.helper=");
    expect(values).toContain("core.hooksPath=/dev/null");
    expect(values).toContain("core.attributesFile=/dev/null");
    expect(values).toContain("core.fsmonitor=false");
    expect(values).toContain("core.logAllRefUpdates=false");
    expect(values.filter((v) => v.startsWith("protocol."))).toEqual([
      "protocol.allow=never",
      "protocol.https.allow=always",
      "protocol.file.allow=always",
    ]);
  });

  test("reads paths literally and keeps the arguments last", () => {
    const { argv } = command();
    expect(argv[0]).toBe("git");
    expect(argv).toContain("--literal-pathspecs");
    expect(argv.slice(-3)).toEqual([
      "fetch",
      "--",
      "https://example.com/r.git",
    ]);
  });

  test("passes the working folder, input and index file through", () => {
    const stdin = new Uint8Array([1]);
    const built = command({ stdin, indexFile: "/scratch/index" });
    expect(built.cwd).toBe("/scratch/repo");
    expect(built.stdin).toBe(stdin);
    expect(built.env.GIT_INDEX_FILE).toBe("/scratch/index");
  });
});
