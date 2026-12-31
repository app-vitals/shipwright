/**
 * A reviewer's prompt version: a content hash over its definition and every
 * plugin file that definition references, directly or through another
 * referenced file. Names are plugin-relative, so a copy of the plugin elsewhere
 * has the same version.
 *
 * A reference is any path in the text that names something the reviewer is
 * given: a file, or a folder below one of PLUGIN_COPY_DIRS (all of its files).
 * A folder needs a slash in its name as written, so that words like `review`
 * are not folders.
 * It is looked up beside the referring file and, when it has a folder part, at
 * the plugin root; after `${CLAUDE_PLUGIN_ROOT}/` or `<plugin-dir>/`, at the
 * root only. Names with spaces are not seen.
 *
 * A reference that leads nowhere is skipped, not refused: definitions also name
 * files of the repository under review, which cannot be told apart. The version
 * changes if such a file appears in the plugin.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { contentHash, type HashedFile } from "./hash.ts";

/** The folders of a plugin a run gets a copy of. */
export const PLUGIN_COPY_DIRS = [".claude-plugin", "agents", "references"];
/** Left out of that copy, so never part of a prompt. */
export const INSTRUCTION_FILES = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md"];

const REFERENCE =
  /(\$\{?CLAUDE_PLUGIN_ROOT\}?\/|<plugin-dir>\/)?([A-Za-z0-9_./-]+)/g;

/** `path` from `root`, or undefined when it is not inside. */
export function below(root: string, path: string): string | undefined {
  const name = relative(root, path);
  const [first] = name.split(sep);
  return name === "" || first === ".." ? undefined : name.split(sep).join("/");
}

/** The files of the prompt. Nothing outside the plugin folder is read. */
export function promptFiles(pluginDir: string, agent: string): HashedFile[] {
  const root = resolve(pluginDir);
  const realRoot = realpathSync(root);
  const files = new Map<string, Uint8Array>();
  const seenDirs = new Set<string>();

  const add = (path: string, folders: boolean): void => {
    const name = below(root, path);
    if (name === undefined || files.has(name)) return;
    const parts = name.split("/");
    if (!PLUGIN_COPY_DIRS.includes(parts[0] as string)) return;
    if (INSTRUCTION_FILES.includes(parts.at(-1) as string)) return;
    let real: string;
    try {
      real = realpathSync(path);
    } catch {
      return;
    }
    // A link may point anywhere: judge where it really leads.
    if (below(realRoot, real) === undefined) return;
    const stat = statSync(real);
    if (stat.isDirectory()) {
      // A whole copied folder is a mention, not a reference to all of it.
      if (!folders || parts.length < 2 || seenDirs.has(real)) return;
      seenDirs.add(real);
      for (const entry of readdirSync(path).sort())
        add(join(path, entry), true);
    } else if (stat.isFile()) {
      const bytes = readFileSync(real);
      files.set(name, bytes);
      follow(path, bytes.toString());
    }
  };

  const follow = (from: string, text: string): void => {
    for (const [, rootPrefix, match] of text.matchAll(REFERENCE)) {
      const target = (match as string).replace(/\.+$/, "");
      const slashed = target.includes("/");
      if (rootPrefix) add(resolve(root, `./${target}`), slashed);
      else if (target !== "" && !target.startsWith("/")) {
        add(resolve(dirname(from), target), slashed);
        if (slashed) add(resolve(root, target), true);
      }
    }
  };

  const definition = `agents/${agent}.md`;
  add(resolve(root, definition), false);
  if (!files.has(definition))
    throw new Error(`no ${definition} inside the plugin folder`);
  return [...files]
    .map(([name, bytes]) => ({ name, bytes }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

export function promptVersion(pluginDir: string, agent: string): string {
  return contentHash(promptFiles(pluginDir, agent));
}
