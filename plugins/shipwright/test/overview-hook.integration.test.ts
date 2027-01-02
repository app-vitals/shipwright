/**
 * Runs the plugin's SessionStart hook command the way a session does and checks
 * what it prints.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PLUGIN = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(PLUGIN, rel), "utf-8");

describe("SessionStart hook", () => {
  const groups = () => JSON.parse(read("hooks/hooks.json")).hooks.SessionStart;

  it("runs for every session start source (no matcher)", () => {
    expect(groups()).toHaveLength(1);
    expect(groups()[0].matcher).toBeUndefined();
    expect(groups()[0].hooks).toHaveLength(1);
    expect(groups()[0].hooks[0].type).toBe("command");
  });

  it("prints the shared and plugin text, separated by a blank line", () => {
    const run = Bun.spawnSync(["sh", "-c", groups()[0].hooks[0].command], {
      env: { PATH: process.env.PATH ?? "", CLAUDE_PLUGIN_ROOT: PLUGIN },
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toBe(
      `${read("references/overview-loop.md")}\n${read("references/overview-plugin.md")}`,
    );
  });
});
