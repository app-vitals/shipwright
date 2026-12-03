/**
 * scripts/run-with-env-file.ts
 * Run a command with variables from a KEY=value env file (e.g. the file
 * `task preview:up -- --env-out` writes) WITHOUT evaluating the file as shell.
 *
 * Usage: bun scripts/run-with-env-file.ts <env-file|""> -- <command> [args...]
 * An empty env-file path skips loading (variables must already be exported).
 */

import { readFileSync } from "node:fs";

const KEY_RE = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Parse KEY=value lines. Values are taken literally (no quotes, expansion or
 * escapes). Blank lines and `#` comments are skipped; any other line that is
 * not `KEY=value` with a valid key — or a value containing NUL — throws.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").replace(/\r$/, "");
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) throw new Error(`env file line ${i + 1}: expected KEY=value`);
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (!KEY_RE.test(key)) {
      throw new Error(`env file line ${i + 1}: invalid key ${JSON.stringify(key)}`);
    }
    if (value.includes("\0")) {
      throw new Error(`env file line ${i + 1}: NUL in value`);
    }
    out[key] = value;
  }
  return out;
}

export function main(argv: string[]): number {
  const sep = argv.indexOf("--");
  if (argv.length < 1 || sep !== 1 || sep === argv.length - 1) {
    console.error('usage: run-with-env-file.ts <env-file|""> -- <command> [args...]');
    return 2;
  }
  const file = argv[0] as string;
  const cmd = argv.slice(sep + 1);
  let loaded: Record<string, string> = {};
  if (file !== "") {
    try {
      loaded = parseEnvFile(readFileSync(file, "utf8"));
    } catch (err) {
      console.error(`[run-with-env-file] ${(err as Error).message}`);
      return 1;
    }
  }
  const proc = Bun.spawnSync(cmd, {
    env: { ...process.env, ...loaded },
    stdio: ["inherit", "inherit", "inherit"],
  });
  return proc.exitCode ?? 1;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
