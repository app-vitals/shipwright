import { describe, expect, it } from "bun:test";
import { buildLaunch, type LaunchParams } from "./launch-args";

const PARAMS: LaunchParams = {
  claudePath: "/opt/tools/claude",
  searchPath: "/usr/bin:/bin",
  oauthToken: "made-up-token",
  apiKey: "made-up-key",
  checkoutDir: "/run/unit/checkout",
  inputsDir: "/run/unit/inputs",
  homeDir: "/run/unit/home",
  pluginDir: "/run/unit/plugin",
  tmpDir: "/run/unit/tmp",
  reviewer: "shipwright:code-reviewer",
  model: "sonnet",
  prompt: "number: 1\ntitle: Change src/cart.ts",
  maxBudgetUsd: 0.5,
};

/** The values that follow a flag, up to the next flag. */
function valuesOf(argv: string[], flag: string): string[] {
  const start = argv.indexOf(flag);
  if (start === -1) return [];
  const rest = argv.slice(start + 1);
  const end = rest.findIndex((a) => a.startsWith("--"));
  return end === -1 ? rest : rest.slice(0, end);
}

describe("buildLaunch", () => {
  const { argv, env, cwd } = buildLaunch(PARAMS);

  it("runs the reviewer as the session's own agent, on the run's model", () => {
    expect(argv.slice(0, 3)).toEqual([PARAMS.claudePath, "-p", PARAMS.prompt]);
    expect(valuesOf(argv, "--agent")).toEqual(["shipwright:code-reviewer"]);
    expect(valuesOf(argv, "--model")).toEqual(["sonnet"]);
    expect(valuesOf(argv, "--plugin-dir")).toEqual([PARAMS.pluginDir]);
    // bare mode does not load plugin agents and offers no Glob or Grep
    expect(argv).not.toContain("--bare");
  });

  it("offers read-only tools only, with no web, write or dispatch tool", () => {
    expect(valuesOf(argv, "--tools")).toEqual(["Read,Glob,Grep"]);
    expect(valuesOf(argv, "--permission-mode")).toEqual(["dontAsk"]);
    expect(argv).not.toContain("--allowedTools");
    expect(argv).not.toContain("--dangerously-skip-permissions");
  });

  it("loads no hooks, settings, MCP servers, commands or session history", () => {
    expect(argv).toContain("--restricted");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv).toContain("--disable-slash-commands");
    expect(argv).toContain("--no-session-persistence");
    expect(argv[argv.indexOf("--setting-sources") + 1]).toBe("");
    expect(argv).not.toContain("--mcp-config");
    expect(argv).not.toContain("--settings");
  });

  it("starts in the checkout and opens only the inputs and the plugin", () => {
    expect(cwd).toBe(PARAMS.checkoutDir);
    expect(valuesOf(argv, "--add-dir")).toEqual([
      PARAMS.inputsDir,
      PARAMS.pluginDir,
    ]);
  });

  it("caps the spend and asks for the event stream", () => {
    expect(valuesOf(argv, "--max-budget-usd")).toEqual(["0.5"]);
    expect(valuesOf(argv, "--output-format")).toEqual(["stream-json"]);
    expect(argv).toContain("--verbose");
  });

  it("builds the child environment from nothing but its parameters", () => {
    expect(env).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "made-up-token",
      HOME: PARAMS.homeDir,
      CLAUDE_CONFIG_DIR: `${PARAMS.homeDir}/.claude`,
      PATH: PARAMS.searchPath,
      TMPDIR: PARAMS.tmpDir,
      CLAUDE_CODE_TMPDIR: PARAMS.tmpDir,
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
  });

  it("passes the API key only when there is no OAuth token", () => {
    for (const oauthToken of [undefined, ""]) {
      const fallback = buildLaunch({ ...PARAMS, oauthToken }).env;
      expect(fallback.ANTHROPIC_API_KEY).toBe("made-up-key");
      expect(fallback).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    }
  });

  it("refuses to build a launch with no credential", () => {
    expect(() =>
      buildLaunch({ ...PARAMS, oauthToken: undefined, apiKey: "" }),
    ).toThrow("no model credential");
  });

  it("keeps both credentials out of the command line", () => {
    for (const secret of ["made-up-token", "made-up-key"]) {
      expect(argv.some((a) => a.includes(secret))).toBe(false);
    }
  });
});
