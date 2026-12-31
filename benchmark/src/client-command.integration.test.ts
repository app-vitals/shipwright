/** spawnClient against small system commands: no model client is started. */
import { afterAll, describe, expect, test } from "bun:test";
import { realpathSync, rmSync } from "node:fs";
import {
  type ClientCommand,
  readClientVersion,
  spawnClient,
} from "./client-command.ts";
import { tempDir } from "./test-plugin.ts";

const cwd = realpathSync(tempDir());
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
const run = (argv: string[], timeoutMs = 10_000) =>
  spawnClient({ argv, cwd, env: { PATH: "/usr/bin:/bin" }, timeoutMs });

describe("spawnClient", () => {
  test("gives the child the built environment and nothing else", async () => {
    const env = { PATH: "/usr/bin:/bin", MADE_UP: "made-up-key" };
    const { stdout } = await spawnClient({
      argv: ["/usr/bin/env"],
      cwd,
      env,
      timeoutMs: 10_000,
    });
    expect(stdout.trim().split("\n").sort()).toEqual(
      Object.entries(env)
        .map(([key, value]) => `${key}=${value}`)
        .sort(),
    );
  });

  test("closes stdin, runs in the folder and reports how it ended", async () => {
    expect(
      await run(["/bin/sh", "-c", "cat; pwd; echo problem >&2; exit 3"]),
    ).toEqual({
      exitCode: 3,
      stdout: `${cwd}\n`,
      stderr: "problem\n",
      timedOut: false,
    });
  });

  test("kills a client that runs too long and keeps its output so far", async () => {
    // The sleep outlives the shell and holds its output open.
    const result = await run(
      ["/bin/sh", "-c", "echo started; sleep 8; echo late"],
      300,
    );
    expect(result).toEqual({
      exitCode: null,
      stdout: "started\n",
      stderr: "",
      timedOut: true,
    });
  });
});

describe("readClientVersion", () => {
  const paths = { claudePath: "/opt/tools/claude", searchPath: "/usr/bin" };
  const ended = { exitCode: 0, stdout: "1.2.3\n", stderr: "", timedOut: false };

  test("asks the client, handing it no credential", async () => {
    const commands: ClientCommand[] = [];
    const version = await readClientVersion(paths, async (command) => {
      commands.push(command);
      return ended;
    });
    expect(version).toBe("1.2.3");
    expect(commands[0]?.argv).toEqual(["/opt/tools/claude", "--version"]);
    expect(Object.keys(commands[0]?.env ?? {}).sort()).toEqual([
      "HOME",
      "PATH",
    ]);
  });

  test("refuses a client that reports none", async () => {
    for (const over of [{ exitCode: 1 }, { stdout: " " }]) {
      const read = readClientVersion(paths, async () => ({
        ...ended,
        ...over,
      }));
      await expect(read).rejects.toThrow("did not report its version");
    }
  });
});
