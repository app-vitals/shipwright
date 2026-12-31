/** Test helper: writes made-up files under a temporary folder. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function writeFiles(dir: string, files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

export const tempDir = () => mkdtempSync(join(tmpdir(), "bench-reviewer-"));

export function writePlugin(
  dir: string,
  name: string,
  files: Record<string, string> = {},
): string {
  return writeFiles(dir, {
    ".claude-plugin/plugin.json": JSON.stringify({ name }),
    "agents/checker.md": "Check the change.\n",
    ...files,
  });
}
