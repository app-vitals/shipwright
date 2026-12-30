import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAncestorEnv } from "./ancestor-env.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fake-proc-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A fake process; with no `env`, its environ file cannot be read. */
function proc(pid: number, ppid: number, env?: Record<string, string>): void {
  const dir = join(root, String(pid));
  mkdirSync(dir);
  writeFileSync(join(dir, "status"), `Name:\tx\nPPid:\t${ppid}\n`);
  if (env)
    writeFileSync(
      join(dir, "environ"),
      Object.entries(env)
        .map(([k, v]) => `${k}=${v}\0`)
        .join(""),
    );
}

describe("readAncestorEnv", () => {
  it("returns only sign-in names, from ancestors and not itself", () => {
    proc(30, 20, { CODEX_API_KEY: "own-synthetic" });
    proc(20, 1, {
      ANTHROPIC_API_KEY: "parent=synthetic",
      OTHER_TOKEN: "other-synthetic",
    });
    proc(1, 0, {});
    expect(readAncestorEnv(root, 30)).toEqual({
      ANTHROPIC_API_KEY: "parent=synthetic",
    });
  });

  it("takes the nearest ancestor's value", () => {
    proc(30, 20);
    proc(20, 10, { ANTHROPIC_API_KEY: "near" });
    proc(10, 0, {
      ANTHROPIC_API_KEY: "far",
      CLAUDE_CODE_OAUTH_TOKEN: "far-only",
    });
    expect(readAncestorEnv(root, 30)).toEqual({
      ANTHROPIC_API_KEY: "near",
      CLAUDE_CODE_OAUTH_TOKEN: "far-only",
    });
  });

  it("walks past an unreadable environ", () => {
    proc(30, 20);
    proc(20, 10);
    proc(10, 0, { ANTHROPIC_AUTH_TOKEN: "synthetic" });
    expect(readAncestorEnv(root, 30)).toEqual({
      ANTHROPIC_AUTH_TOKEN: "synthetic",
    });
  });

  it("stops at an unreadable status or a repeated pid", () => {
    proc(30, 20);
    proc(20, 30, { CODEX_API_KEY: "synthetic" });
    expect(readAncestorEnv(root, 30)).toEqual({ CODEX_API_KEY: "synthetic" });
    proc(50, 40);
    expect(readAncestorEnv(root, 50)).toEqual({});
  });

  it("returns nothing without a proc directory", () => {
    expect(readAncestorEnv(join(root, "missing"), 30)).toEqual({});
  });
});
