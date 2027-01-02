/**
 * Content guard for the overview a session receives at start: the shared loop
 * file plus the plugin's skill lines, in both generated trees.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PLUGIN = join(import.meta.dir, "..");
const MCP_TOOLS = join(PLUGIN, "../../mcp-server/src/tools");
const read = (rel: string) => readFileSync(join(PLUGIN, rel), "utf-8");

const SHARED = `Shipwright has two concerns: the Shipwright loop, and agent operations.

1. The Shipwright loop: how work gets built.
- New features start with prd, which ends in a spec or a roadmap.
- All new work goes through plan-session, which creates the tasks. Build tasks are not filed directly.
- The loop then runs dev-task, review, patch and merge (merge is opt-in). Running plan-session inside the loop is experimental.
- Each step is run by an agent or a person.
`;

const PLUGIN_LINES = `2. Agent operations: how work is going and how to improve it.
- Progress: task-store and pull-requests.
- Blocked or stuck: unblock and investigate-stuck.
- Patrol tasks waiting for a person: system-cron-triage.
- Learnings: learn and learn-dream.
The steps named here are skills in this plugin: run one, or ask an agent to.
`;

/** Tool names pinned by the MCP server's own registry snapshot tests. */
const mcpTools: string[] = [
  "registry.snapshot.json",
  "chat/chat-registry.snapshot.json",
].flatMap((f) => JSON.parse(readFileSync(join(MCP_TOOLS, f), "utf-8")));

const NAMED_SKILLS = [
  "prd",
  "plan-session",
  "dev-task",
  "review",
  "patch",
  "merge",
  "task-store",
  "pull-requests",
  "unblock",
  "investigate-stuck",
  "system-cron-triage",
  "learn",
  "learn-dream",
];

for (const tree of ["references", "codex/references"]) {
  describe(`${tree}: session-start overview`, () => {
    const shared = () => read(`${tree}/overview-loop.md`);
    const plugin = () => read(`${tree}/overview-plugin.md`);
    const text = () => `${shared()}\n${plugin()}`;

    it("holds the approved text", () => {
      expect(shared()).toBe(SHARED);
      expect(plugin()).toBe(PLUGIN_LINES);
    });

    it("is under 2,048 characters", () => {
      expect(text().length).toBeLessThan(2048);
    });

    it("names no MCP tool", () => {
      expect(mcpTools).toContain("tasks_list");
      expect(mcpTools).toContain("chat_send");
      const words = new Set(text().match(/[A-Za-z0-9_]+/g));
      expect(mcpTools.filter((t) => words.has(t))).toEqual([]);
    });

    it("names only skills that exist", () => {
      // Names in the "- Label: a and b." bullets, so a new one is checked too.
      const listed = [...plugin().matchAll(/^- [^:]+: (.+)\.$/gm)].flatMap(
        (m) => (m[1] as string).split(/, | and /),
      );
      expect(listed.length).toBeGreaterThan(0);
      for (const name of NAMED_SKILLS) expect(text()).toContain(name);
      for (const name of new Set([...NAMED_SKILLS, ...listed])) {
        expect({
          name,
          exists: existsSync(join(PLUGIN, "skills", name, "SKILL.md")),
        }).toEqual({ name, exists: true });
      }
    });
  });
}
