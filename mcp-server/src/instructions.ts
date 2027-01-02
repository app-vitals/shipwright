/**
 * instructions.ts
 * The MCP `instructions` for one connection: the Shipwright overview shared
 * with the plugin, then what this connection's own tools offer. A tool the
 * connection is not served is never named, and no plugin skill is presented as
 * something the reader can run.
 */

import { readFileSync } from "node:fs";

/** Generated from plugin-src/ by `bun run generate:plugin`. */
const OVERVIEW_LOOP = readFileSync(
  new URL(
    "../../plugins/shipwright/references/overview-loop.md",
    import.meta.url,
  ),
  "utf8",
).trimEnd();

const READ_LINES: readonly (readonly [string, readonly string[]])[] = [
  [
    "Progress",
    [
      "sessions_list",
      "session_get",
      "tasks_list",
      "task_get",
      "prs_list",
      "pr_get",
    ],
  ],
  ["Blocked or stuck", ["blocked_overview"]],
  [
    "Metrics and outcomes",
    [
      "metrics_catalog",
      "metric_get",
      "perfect_pr",
      "review_findings",
      "adherence_trend",
      "adherence_explain",
      "adherence_skipped",
      "adherence_run",
    ],
  ],
];

/** Without this one a connection cannot message agents at all. */
const SEND_TOOL = "chat_send";
const MESSAGE_TOOLS = ["chat_agents_list", SEND_TOOL, "chat_wait"];

const joinWithAnd = (names: readonly string[]): string =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** `served` is the names tools/list returns to this connection. */
export function buildInstructions(served: ReadonlySet<string>): string {
  const has = (name: string) => served.has(name);
  const canMessage = has(SEND_TOOL);
  const readLines = READ_LINES.flatMap(([label, tools]) => {
    const names = tools.filter(has);
    return names.length ? [`- ${label}: ${names.join(", ")}.`] : [];
  });
  if (!readLines.length && canMessage) {
    readLines.push("- Progress, blocks and outcomes: ask an agent.");
  }
  return [
    OVERVIEW_LOOP,
    "",
    "2. Agent operations: how work is going and how to improve it.",
    ...readLines,
    "- Patrol tasks waiting for a person are handled by the system-cron-triage step.",
    "- Learnings are captured by the learn and learn-dream steps.",
    canMessage
      ? `To have a step run, ask an agent with ${joinWithAnd(MESSAGE_TOOLS.filter(has))}.`
      : "This connection cannot message agents, so a person asks an agent to run a step.",
  ].join("\n");
}
