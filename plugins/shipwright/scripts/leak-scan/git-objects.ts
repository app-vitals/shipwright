/**
 * Whether a hex value names a git object in one of the given repos. The value is
 * passed on stdin, never as an argument, and anything that goes wrong (no git,
 * no repo, a shallow clone without the object) is a no.
 */
import { spawnSync } from "node:child_process";

const TIMEOUT_MS = 10_000;

/** Without the variables that would point git at another repository. */
export function gitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
  );
  // A partial clone must not fetch a missing object.
  return { ...env, GIT_NO_LAZY_FETCH: "1" };
}

export function gitObjectLookup(repos: string[]): (hex: string) => boolean {
  const known = new Map<string, boolean>();
  return (hex) => {
    if (!/^[0-9a-f]{40}$/i.test(hex)) return false;
    const oid = hex.toLowerCase();
    let found = known.get(oid);
    if (found === undefined) {
      found = repos.some((repo) => {
        const r = spawnSync("git", ["-C", repo, "cat-file", "--batch-check"], {
          input: `${oid}\n`,
          env: gitEnv(),
          encoding: "utf8",
          stdio: ["pipe", "pipe", "ignore"],
          timeout: TIMEOUT_MS,
        });
        // `<id> <type> <size>`, not `<id> missing`. The whole id: in a SHA-256
        // repo 40 characters are only a short name.
        const object = new RegExp(`^${oid} (blob|tree|commit|tag) \\d+$`, "m");
        return r.status === 0 && object.test(r.stdout);
      });
      known.set(oid, found);
    }
    return found;
  };
}
