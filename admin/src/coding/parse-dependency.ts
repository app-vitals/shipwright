/**
 * admin/src/coding/parse-dependency.ts
 *
 * Hand-mirrored copy of task-store/src/dependency.ts's parseDependency() —
 * admin is deliberately decoupled from @shipwright/task-store. Parity is
 * enforced by task-store/src/parse-dependency-parity.unit.test.ts and the
 * type-level check in task-store/src/blocked-by-type-parity.check.ts.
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

/** The minimal dependency shape a flagged edge is judged on. */
export interface EdgeGateTask {
  status: string;
  releasedAt?: string | null;
  deployedAt?: string | null;
}

const GATE_CLOSED_STATUSES = ["released", "deployed", "done", "merged"];

/**
 * Mirror of task-store's isFlaggedEdgeSatisfied(): `@released` is gated on
 * `releasedAt`, `@deployed` on `deployedAt`, status only has to be closed.
 * `done` / `cancelled` and a status exactly equal to the gate always satisfy.
 */
export function isFlaggedEdgeSatisfied(
  gate: DependencyGate,
  dep: EdgeGateTask,
): boolean {
  if (dep.status === "cancelled" || dep.status === "done") return true;
  if (dep.status === gate) return true;
  // A deployed task has shipped, so it satisfies @released even unstamped.
  if (dep.status === "deployed") return true;
  if (!GATE_CLOSED_STATUSES.includes(dep.status)) return false;
  return Boolean(gate === "released" ? dep.releasedAt : dep.deployedAt);
}
