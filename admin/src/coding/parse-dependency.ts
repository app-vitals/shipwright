/**
 * admin/src/coding/parse-dependency.ts
 *
 * KEPT copy of task-store/src/dependency.ts's parseDependency(): admin cannot
 * import @shipwright/task-store (no dependency edge, task-store devDepends on
 * admin, and admin is being extracted into app-vitals/agent), and the task API
 * serves raw `dependencies` strings with no parsed form. Parity is enforced by
 * task-store/src/parse-dependency-parity.unit.test.ts and the type-level check
 * in task-store/src/blocked-by-type-parity.check.ts. The admin-only mirror of
 * isFlaggedEdgeSatisfied() had no consumer and was removed.
 *
 * A `dependencies` entry is `ID` or `ID@released|deployed`. Admin UI code must
 * never read a raw entry as a task id — always go through parseDependency().
 */

export const DEPENDENCY_GATES = ["released", "deployed"] as const;
export type DependencyGate = (typeof DEPENDENCY_GATES)[number];

export interface ParsedDependency {
  id: string;
  gate: DependencyGate | null;
}

export function parseDependency(entry: string): ParsedDependency {
  const at = entry.lastIndexOf("@");
  if (at > 0) {
    const suffix = entry.slice(at + 1);
    const gate = DEPENDENCY_GATES.find((g) => g === suffix);
    if (gate) return { id: entry.slice(0, at), gate };
  }
  return { id: entry, gate: null };
}
