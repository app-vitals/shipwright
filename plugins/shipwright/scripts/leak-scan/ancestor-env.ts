/**
 * Model sign-in variables held in the environment of parent processes. Reads
 * only the names below; never logs or persists a value.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const SIGN_IN_NAMES = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CODEX_API_KEY",
];

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function parentOf(procRoot: string, pid: number): number {
  const status = read(join(procRoot, String(pid), "status"));
  return Number(status?.match(/^PPid:\s*(\d+)/m)?.[1] ?? 0);
}

/**
 * Sign-in variables of the ancestors of `pid`, the nearest one winning. An
 * unreadable environ is passed over; without a proc directory this is empty.
 */
export function readAncestorEnv(
  procRoot = "/proc",
  pid: number = process.pid,
): Record<string, string> {
  const out: Record<string, string> = {};
  const seen = new Set([pid]);
  let next = parentOf(procRoot, pid);
  while (next > 0 && !seen.has(next)) {
    seen.add(next);
    const environ = read(join(procRoot, String(next), "environ")) ?? "";
    for (const entry of environ.split("\0")) {
      const at = entry.indexOf("=");
      const name = entry.slice(0, at);
      const value = entry.slice(at + 1);
      if (at > 0 && value && SIGN_IN_NAMES.includes(name)) out[name] ??= value;
    }
    next = parentOf(procRoot, next);
  }
  return out;
}
