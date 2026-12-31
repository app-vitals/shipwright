/**
 * Whether a tree's symlinks stay inside the checkout, decided from the tree
 * alone, before anything is written. No I/O.
 */

const MAX_HOPS = 40; // Linux's own limit on a chain of links

/** macOS file systems ignore case and Unicode form by default. */
const fold = (path: string) => path.normalize("NFD").toLowerCase();

function stays(
  link: string,
  target: string,
  targets: Map<string, string>,
  key: (path: string) => string,
): boolean {
  const at = link.split("/").slice(0, -1);
  const rest: string[] = [];
  let hops = 0;
  const follow = (to: string) => {
    if (to === "" || to.startsWith("/") || ++hops > MAX_HOPS) return false;
    rest.unshift(...to.split("/"));
    return true;
  };
  if (!follow(target)) return false;

  for (let part = rest.shift(); part !== undefined; part = rest.shift()) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (at.pop() === undefined) return false;
      continue;
    }
    if (part.toLowerCase() === ".git") return false;
    at.push(part);
    const next = targets.get(key(at.join("/")));
    if (next === undefined) continue;
    at.pop();
    if (!follow(next)) return false;
  }
  return true;
}

/** The first link that leaves the checkout or reaches into .git, if any. */
export function unsafeSymlink(
  links: [path: string, target: string][],
): string | undefined {
  // Both ways a file system may match names, so either one can refuse.
  const lookups = [(path: string) => path, fold].map((key) => ({
    key,
    targets: new Map(links.map(([path, target]) => [key(path), target])),
  }));
  return links.find(([path, target]) =>
    lookups.some(({ key, targets }) => !stays(path, target, targets, key)),
  )?.[0];
}
