/**
 * scripts/test-env-preload.integration.test.ts
 *
 * Regression coverage for the gap flagged in review of SEN-4.2: the root
 * bunfig.toml `[test] preload` (scripts/test-env-preload.ts) only fires for
 * `bun test` invocations whose cwd is the repo root — it does not fire for a
 * subpackage's own `test` script (cwd inside e.g. mcp-server/), since Bun
 * does not walk up to a parent bunfig.toml for that invocation shape. The
 * first suite spawns the real `bun run test` command from inside each
 * subpackage, with conflicting values pre-exported by the "parent shell", and
 * asserts the subpackage's own script prefix (not the root preload) still
 * wins before the test file runs.
 *
 * The second suite runs the preload for real, in a scratch project, under a
 * hostile global git config and asserts that git processes spawned by a test
 * do not read it.
 *
 * Neither invariant can be exercised by a unit test calling `setTestEnv()`
 * directly.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const SUBPACKAGES = [
  "admin",
  "agent",
  "benchmark",
  "mcp-server",
  "metrics",
  "plugins/shipwright",
  "task-store",
];
const FIXTURE_FILENAME =
  "__test-env-preload-fixture.integration-fixture.test.ts";
const fixturePath = (pkg: string) => join(REPO_ROOT, pkg, FIXTURE_FILENAME);

async function run(cmd: string[], cwd: string, env: Record<string, string>) {
  const proc = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(exitCode, `fixture test process failed:\n${stderr}`).toBe(0);
  return stdout;
}

describe("subpackage `bun run test` invocation", () => {
  beforeAll(() => {
    for (const pkg of SUBPACKAGES) {
      writeFileSync(
        fixturePath(pkg),
        `import { test } from "bun:test";
test("prints the env for the spawning integration test to read", () => {
  for (const key of ["NODE_ENV", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"])
    console.log(\`FIXTURE_\${key}=\${process.env[key]}\`);
});
`,
      );
    }
  });

  afterAll(() => {
    for (const pkg of SUBPACKAGES) rmSync(fixturePath(pkg), { force: true });
  });

  test.each(SUBPACKAGES)(
    "%s: the script prefix overrides conflicting parent values",
    async (pkg) => {
      const stdout = await run(
        ["bun", "run", "test", FIXTURE_FILENAME],
        join(REPO_ROOT, pkg),
        {
          NODE_ENV: "production",
          GIT_CONFIG_GLOBAL: "/somewhere/else/.gitconfig",
          GIT_CONFIG_NOSYSTEM: "0",
        },
      );

      expect(stdout).toContain("FIXTURE_NODE_ENV=test\n");
      expect(stdout).toContain("FIXTURE_GIT_CONFIG_GLOBAL=/dev/null\n");
      expect(stdout).toContain("FIXTURE_GIT_CONFIG_NOSYSTEM=1\n");
    },
    15_000,
  );
});

describe("root preload", () => {
  let scratch: string;

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "test-env-preload-"));
    const preload = join(import.meta.dir, "test-env-preload.ts");
    writeFileSync(
      join(scratch, "bunfig.toml"),
      `[test]\npreload = [${JSON.stringify(preload)}]\n`,
    );
    writeFileSync(
      join(scratch, "hostile.gitconfig"),
      "[shipwright]\n\tprobe = leaked\n",
    );
    // Bun.spawn/spawnSync without an explicit `env` hand the child the env
    // `bun test` started with, not the preload's changes, so the fixture
    // passes `process.env` to it.
    writeFileSync(
      join(scratch, "fixture.test.ts"),
      `import { test } from "bun:test";
import { spawnSync } from "node:child_process";
const args = ["config", "--default", "unset", "--get", "shipwright.probe"];
test("prints what each spawned git process sees", async () => {
  const seen = {
    node: spawnSync("git", args, { encoding: "utf8" }).stdout,
    shell: await Bun.$\`git \${args}\`.text(),
    bun: Bun.spawnSync(["git", ...args], { env: { ...process.env } }).stdout.toString(),
  };
  for (const [api, value] of Object.entries(seen))
    console.log(\`FIXTURE_\${api}=\${value.trim()}\`);
});
`,
    );
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  test("git processes spawned by a test ignore a hostile global config", async () => {
    const stdout = await run(["bun", "test", "./fixture.test.ts"], scratch, {
      GIT_CONFIG_GLOBAL: join(scratch, "hostile.gitconfig"),
    });

    expect(stdout).toContain("FIXTURE_node=unset\n");
    expect(stdout).toContain("FIXTURE_shell=unset\n");
    expect(stdout).toContain("FIXTURE_bun=unset\n");
  }, 15_000);
});
