/**
 * How the benchmark starts the model client. The runner is injected, as in
 * git-command.ts, so that no test makes a model call.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { Launch } from "./launch-args.ts";

export interface ClientCommand extends Launch {
  /** The client is killed after this long. */
  timeoutMs: number;
}

export interface ClientResult {
  /** Null when a signal ended the client. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type ClientRunner = (command: ClientCommand) => Promise<ClientResult>;

/**
 * The client and the search path it runs with. Relative PATH entries are
 * dropped, so that nothing in a working folder can stand in for the client.
 */
export function findClient(env: NodeJS.ProcessEnv, claudePath?: string) {
  const searchPath = (env.PATH ?? "")
    .split(delimiter)
    .filter((entry) => isAbsolute(entry))
    .join(delimiter);
  const client = claudePath ?? Bun.which("claude", { PATH: searchPath });
  if (!client)
    throw new Error("the model client, claude, was not found on PATH");
  return { claudePath: client, searchPath };
}

/** How long the output may stay open after the client itself has ended. */
const DRAIN_MS = 2_000;

/** Reads as it comes, so that output so far is kept when the client is killed. */
function collect(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      text += decoder.decode(chunk.value, { stream: true });
    }
  })().catch(() => {});
  return { done, cancel: () => reader.cancel(), text: () => text };
}

/** The child gets `env` and nothing of this process's own; stdin is closed. */
export const spawnClient: ClientRunner = async ({
  argv,
  env,
  cwd,
  timeoutMs,
}) => {
  const child = Bun.spawn(argv, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const outputs = [collect(child.stdout), collect(child.stderr)] as const;
  let timedOut = false;
  const kill = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  await child.exited;
  clearTimeout(kill);
  // A process the client started may still hold its output open.
  const drain = setTimeout(() => {
    for (const output of outputs) void output.cancel().catch(() => {});
  }, DRAIN_MS);
  await Promise.all(outputs.map((output) => output.done));
  clearTimeout(drain);
  const [stdout, stderr] = outputs.map((output) => output.text());
  return {
    exitCode: child.exitCode,
    stdout: stdout as string,
    stderr: stderr as string,
    timedOut,
  };
};

/** What `--version` prints. The client gets no credential for it. */
export async function readClientVersion(
  { claudePath, searchPath }: { claudePath: string; searchPath: string },
  run: ClientRunner = spawnClient,
): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), "client-version-"));
  try {
    const { exitCode, stdout } = await run({
      argv: [claudePath, "--version"],
      env: { HOME: home, PATH: searchPath },
      cwd: home,
      timeoutMs: 30_000,
    });
    const version = stdout.trim();
    if (exitCode !== 0 || !version)
      throw new Error("the model client did not report its version");
    return version;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
