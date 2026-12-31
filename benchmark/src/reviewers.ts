/**
 * The reviewers a run can use: the committed file, plus an optional uncommitted
 * file beside it for the operator's own. Violations name the file and field.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  assertSupportedSchema,
  type Schema,
  validateText,
} from "../../plugins/shipwright/scripts/config-schemas.ts";
import schema from "../schemas/reviewers.schema.json" with { type: "json" };
import type { Violation } from "./format.ts";
import { promptFiles } from "./prompt-version.ts";

export const REVIEWERS_FILE = join(import.meta.dir, "../reviewers.json");
export const LOCAL_REVIEWERS_FILE = join(
  import.meta.dir,
  "../reviewers.local.json",
);
const INSTALLED_PLUGINS_FILE = join(
  homedir(),
  ".claude/plugins/installed_plugins.json",
);

assertSupportedSchema(schema, "reviewers.schema.json");

export interface Reviewer {
  id: string;
  /** Subagent type, `plugin:agent`. */
  type: string;
  agent: string;
  /** Absolute path of the plugin folder. */
  pluginDir: string;
  areas?: string[];
  publishable: boolean;
}

interface Entry {
  id: string;
  type: string;
  plugin: { path?: string; installed?: string };
  areas?: string[];
  publishable?: boolean;
}

export type LoadedReviewers =
  | { ok: true; reviewers: Reviewer[] }
  | { ok: false; violations: Violation[] };

export interface ReviewerFiles {
  file?: string;
  /** Defaults to `reviewers.local.json` beside `file`; may be absent. */
  localFile?: string;
  installedPluginsFile?: string;
}

function parseJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function installedDir(key: string, listFile: string): string | undefined {
  const list = parseJson(listFile) as
    | { plugins?: Record<string, { scope?: string; installPath?: string }[]> }
    | undefined;
  const installs = list?.plugins?.[key] ?? [];
  return (installs.find((i) => i.scope === "user") ?? installs[0])?.installPath;
}

/** The entry as a loadable reviewer, or the field at fault and why. */
function resolveEntry(
  entry: Entry,
  baseDir: string,
  listFile: string,
): Reviewer | { field: string; message: string } {
  const { path, installed } = entry.plugin;
  if ((path === undefined) === (installed === undefined))
    return { field: "plugin", message: "needs one of path or installed" };

  const source = path === undefined ? "installed" : "path";
  const pluginDir =
    path === undefined
      ? installedDir(installed as string, listFile)
      : resolve(baseDir, path);
  const manifest = pluginDir
    ? (parseJson(join(pluginDir, ".claude-plugin/plugin.json")) as
        | { name?: unknown }
        | undefined)
    : undefined;
  if (!pluginDir || !manifest)
    return {
      field: `plugin.${source}`,
      message:
        source === "path"
          ? "no plugin with a manifest at this path"
          : "the plugin is not installed",
    };

  const [plugin, agent] = entry.type.split(":") as [string, string];
  if (manifest.name !== plugin)
    return { field: "type", message: "does not start with the plugin's name" };
  try {
    promptFiles(pluginDir, agent);
  } catch {
    return { field: "type", message: "the plugin has no such agent" };
  }
  return {
    id: entry.id,
    type: entry.type,
    agent,
    pluginDir,
    ...(entry.areas && { areas: entry.areas }),
    publishable: entry.publishable ?? false,
  };
}

export function loadReviewers({
  file = REVIEWERS_FILE,
  localFile = join(dirname(file), basename(LOCAL_REVIEWERS_FILE)),
  installedPluginsFile = INSTALLED_PLUGINS_FILE,
}: ReviewerFiles = {}): LoadedReviewers {
  const violations: Violation[] = [];
  const reviewers: Reviewer[] = [];
  const ids = new Set<string>();

  for (const path of [file, ...(existsSync(localFile) ? [localFile] : [])]) {
    const name = basename(path);
    const fail = (field: string, message: string) =>
      violations.push({ file: name, field, message });
    if (!existsSync(path)) {
      fail("(root)", "is missing");
      continue;
    }
    const text = readFileSync(path, "utf8");
    const errors = validateText(name, text, schema as Schema);
    for (const e of errors) fail(e.field, e.message);
    if (errors.length > 0) continue;

    const entries = JSON.parse(text).reviewers as Entry[];
    for (const [i, entry] of entries.entries()) {
      if (ids.has(entry.id)) {
        fail(`reviewers[${i}].id`, "duplicate reviewer id");
        continue;
      }
      ids.add(entry.id);
      const result = resolveEntry(entry, dirname(path), installedPluginsFile);
      if ("message" in result)
        fail(
          `reviewers[${i}].${result.field}`,
          `reviewer ${entry.id}: ${result.message}`,
        );
      else reviewers.push(result);
    }
  }
  return violations.length > 0
    ? { ok: false, violations }
    : { ok: true, reviewers };
}
