/**
 * scripts/test-env-preload.ts
 *
 * Wired into bunfig.toml's `[test] preload` array so this runs before any
 * test file loads, for every `bun test` invocation whose cwd is the repo
 * root — the root suite and any single-file invocation run from root
 * (`bun test path/to/file.test.ts`). This is defense-in-depth so
 * `buildSentryInitOptions()` (@app-vitals/agent-lib/sentry) reliably treats test runs as
 * inert, without depending on the invoking shell/CI/human not already having
 * exported a conflicting NODE_ENV.
 *
 * Bun does not apply a root bunfig.toml's preload to a `bun test` run whose
 * cwd is a subpackage directory (no local bunfig.toml there) — each
 * subpackage's own `test` script (mcp-server, task-store, agent, metrics,
 * admin, plugins/shipwright) carries an explicit `NODE_ENV=test`
 * prefix as a second guard for that invocation shape, until Bun supports
 * preload inheritance for nested/filtered runs.
 *
 * The same two places also hide the machine's global and system git config.
 * A developer's or agent's `~/.gitconfig` (for example a `url.*.insteadOf`
 * rewrite of https://github.com/) otherwise leaks into tests that create real
 * git repos and makes them fail.
 *
 * Caveat: Bun.spawn/Bun.spawnSync without an explicit `env` hand the child the
 * env `bun test` started with, so changes made here do not reach it. A test
 * that runs git that way must pass `env: { ...process.env }`. node:child_process
 * and Bun.$ see the changes without it.
 */

/** Makes git ignore the global and system config. */
export const GIT_ISOLATION_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

export function setTestEnv(): void {
  process.env.NODE_ENV = "test";
  Object.assign(process.env, GIT_ISOLATION_ENV);
}

setTestEnv();
