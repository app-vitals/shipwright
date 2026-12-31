/**
 * The copy of a reviewer's plugin that a run loads: PLUGIN_COPY_DIRS without
 * instruction files. It is read once per unit and written as plain files, so
 * every attempt loads the same definition and no link leads out of the copy.
 */
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { HashedFile } from "./hash.ts";
import {
  below,
  INSTRUCTION_FILES,
  PLUGIN_COPY_DIRS,
} from "./prompt-version.ts";

/**
 * A link inside the plugin is read as what it names. One that leads outside,
 * nowhere, or back to a folder it is in is left out.
 */
export function readPluginCopy(pluginDir: string): HashedFile[] {
  const root = realpathSync(pluginDir);
  const files: HashedFile[] = [];
  const read = (name: string, parents: string[]): void => {
    if (INSTRUCTION_FILES.includes(name.split("/").at(-1) as string)) return;
    let real: string;
    try {
      real = realpathSync(join(root, name));
    } catch {
      return;
    }
    if (below(root, real) === undefined || parents.includes(real)) return;
    const stat = statSync(real);
    if (stat.isFile()) files.push({ name, bytes: readFileSync(real) });
    else if (stat.isDirectory())
      for (const entry of readdirSync(real))
        read(`${name}/${entry}`, [...parents, real]);
  };
  for (const dir of PLUGIN_COPY_DIRS) read(dir, []);
  return files;
}

export function writePluginCopy(files: HashedFile[], dir: string): void {
  for (const { name, bytes } of files) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), bytes);
  }
}

/** The version the manifest gives, else the package file beside it. */
export function pluginVersion(pluginDir: string): string | null {
  for (const file of [".claude-plugin/plugin.json", "package.json"]) {
    try {
      const { version } = JSON.parse(
        readFileSync(join(pluginDir, file), "utf8"),
      );
      if (typeof version === "string") return version;
    } catch {
      // Neither file has to exist.
    }
  }
  return null;
}
