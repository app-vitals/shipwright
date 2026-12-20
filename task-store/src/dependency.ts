/**
 * task-store/src/dependency.ts
 *
 * Shared parser for entries of a task's `dependencies` array. An entry is
 * either a bare task id (`ID`) or an id with a per-edge status gate
 * (`ID@released` | `ID@deployed`).
 *
 * Every consumer MUST go through parseDependency() — never read a raw entry
 * as an id (the `dependency-consumers.content.test.ts` guard enforces this).
 * admin cannot import task-store, so admin/src/coding/parse-dependency.ts keeps
 * a mirrored copy, kept in lockstep by a parity test.
 *
 * Gate semantics: `@released` is gated on the dependency's `releasedAt`,
 * `@deployed` on its `deployedAt`, with the status only having to be closed
 * (see isFlaggedEdgeSatisfied). Unflagged entries keep the
 * CLOSED_STATUSES rule (see blocked-by.ts / ready.ts).
 */

export const DEPENDENCY_GATES = ["released", "deployed"] as const;
export type DependencyGate = (typeof DEPENDENCY_GATES)[number];

export interface ParsedDependency {
  /** The bare dependency task id (flag stripped). */
  id: string;
  /** The per-edge status gate, or null for an unflagged entry. */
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

/** Statuses at which a flagged edge's timestamp is consulted. */
const GATE_CLOSED_STATUSES = ["released", "deployed", "done", "merged"];

/** The minimal dependency shape a flagged edge is judged on. */
export interface EdgeGateTask {
  status: string;
  releasedAt?: string | null;
  deployedAt?: string | null;
}

/**
 * True when a flagged edge is satisfied. `@released` is gated on `releasedAt`
 * and `@deployed` on `deployedAt`; the status only has to be closed
 * (released, deployed, done or merged). A `deployed` task has shipped, so it
 * satisfies `@released` whether or not releasedAt is set. Back-compat: a task
 * whose status is exactly the gate satisfies it even if its timestamp was
 * never stamped (rows predating the rule), and `done` / `cancelled` still
 * satisfy every flagged edge.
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
  const stamp = gate === "released" ? dep.releasedAt : dep.deployedAt;
  return Boolean(stamp);
}

/** Bare ids for a task's dependency entries (flags stripped). */
export function dependencyIds(
  entries: readonly string[] | undefined,
): string[] {
  return (entries ?? []).map((e) => parseDependency(e).id);
}

/**
 * Write-path validation for a dependency entry. Returns an error message, or
 * null when valid: `ID`, `ID@released` or `ID@deployed`. Any other `@` use
 * (`ID@merged`, `ID@`, `@released`, `A@B@released`) is rejected so a typo'd
 * gate can never silently degrade to an unflagged edge.
 */
export function validateDependencyEntry(entry: string): string | null {
  const at = entry.indexOf("@");
  if (at === -1) return null;
  const suffix = entry.slice(at + 1);
  const id = entry.slice(0, at);
  if (
    id.length > 0 &&
    !id.includes("@") &&
    DEPENDENCY_GATES.some((g) => g === suffix)
  ) {
    return null;
  }
  return `invalid dependency '${entry}': a suffix must be exactly @${DEPENDENCY_GATES.join(" or @")}`;
}
