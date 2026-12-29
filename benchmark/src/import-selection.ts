/**
 * Which bugs become cases, and of which kind.
 *
 * The rule: order the projects, and each project's bugs, by a SHA-256 of the
 * seed and the name; then take one bug from each project in turn. Walking that
 * order, a bug that passes the checks takes the kind its project has fewer of,
 * then the kind the set has fewer of, then defect. A skipped bug is followed by
 * the next in the same order, and no bug is visited twice.
 */
import { createHash } from "node:crypto";
import type { Case } from "./format.ts";

export interface Project {
  name: string;
  bugIds: string[];
}

export type Counts = Record<Case["kind"], number>;

function ordered(seed: string, keys: string[], key: (k: string) => string) {
  const rank = (k: string) =>
    createHash("sha256")
      .update(`${seed}\0${key(k)}`)
      .digest("hex");
  return [...keys].sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
}

export function selectionOrder(
  seed: string,
  projects: Project[],
): { project: string; bugId: string }[] {
  const bugs = new Map(projects.map((p) => [p.name, p.bugIds]));
  const queues = ordered(seed, [...bugs.keys()], (name) => name).map(
    (project) => ({
      project,
      ids: ordered(seed, bugs.get(project) ?? [], (id) => `${project}\0${id}`),
    }),
  );
  const rounds = Math.max(0, ...queues.map((q) => q.ids.length));
  return Array.from({ length: rounds }, (_, round) =>
    queues.flatMap(({ project, ids }) => {
      const bugId = ids[round];
      return bugId === undefined ? [] : [{ project, bugId }];
    }),
  ).flat();
}

/** Undefined once both kinds have what is wanted. */
export function pickKind(
  project: Counts,
  total: Counts,
  want: Counts,
): Case["kind"] | undefined {
  const [first] = (["defect", "clean"] as const)
    .filter((kind) => total[kind] < want[kind])
    .sort((a, b) => project[a] - project[b] || total[a] - total[b]);
  return first;
}
