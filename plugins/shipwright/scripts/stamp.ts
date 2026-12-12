/**
 * plugins/shipwright/scripts/stamp.ts
 *
 * Prints the run stamp as JSON for document registration (quality-recording 4.2):
 *   {"pluginVersion": "1.2.3", "model": "claude-..." | null, "ranBy": "person" | "agent_with_person" | "agent_autonomous"}
 *
 * - pluginVersion: `version` from `.claude-plugin/plugin.json` under the plugin root
 *   (CLAUDE_PLUGIN_ROOT, else the directory above scripts/). Omitted when the
 *   manifest carries none (an unstamped dev checkout) so the store keeps null.
 * - model: ANTHROPIC_MODEL when set and non-blank, else null. Never guessed.
 * - ranBy: `agent_autonomous` with --autonomous; else `agent_with_person` when
 *   SHIPWRIGHT_AGENT_ID is set; else `person`.
 *
 * Usage: bun run "${CLAUDE_PLUGIN_ROOT}/scripts/stamp.ts" [--autonomous]
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type RanBy = "person" | "agent_with_person" | "agent_autonomous";

export interface Stamp {
  pluginVersion?: string;
  model: string | null;
  ranBy: RanBy;
}

export function readPluginVersion(pluginRoot: string): string | undefined {
  try {
    const manifest = JSON.parse(
      readFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), "utf-8"),
    );
    const v = typeof manifest.version === "string" ? manifest.version.trim() : "";
    return v === "" ? undefined : v;
  } catch {
    return undefined;
  }
}

export function resolveRanBy(
  autonomous: boolean,
  env: Record<string, string | undefined>,
): RanBy {
  if (autonomous) return "agent_autonomous";
  return (env.SHIPWRIGHT_AGENT_ID ?? "").trim() !== ""
    ? "agent_with_person"
    : "person";
}

export function buildStamp(opts: {
  pluginRoot: string;
  autonomous: boolean;
  env: Record<string, string | undefined>;
}): Stamp {
  const pluginVersion = readPluginVersion(opts.pluginRoot);
  const model = (opts.env.ANTHROPIC_MODEL ?? "").trim();
  return {
    ...(pluginVersion ? { pluginVersion } : {}),
    model: model === "" ? null : model,
    ranBy: resolveRanBy(opts.autonomous, opts.env),
  };
}

if (import.meta.main) {
  const root =
    (process.env.CLAUDE_PLUGIN_ROOT ?? "").trim() ||
    join(import.meta.dir, "..");
  const stamp = buildStamp({
    pluginRoot: root,
    autonomous: process.argv.includes("--autonomous"),
    env: process.env,
  });
  console.log(JSON.stringify(stamp));
}
