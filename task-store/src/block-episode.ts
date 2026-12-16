/**
 * task-store/src/block-episode.ts
 *
 * Pure open/close decision for block episodes (pipeline-friction Feature 1). No I/O.
 *
 * An episode opens when a task or PR record becomes blocked and closes when it stops
 * being blocked. The decision is made from the combined before/after change, never
 * field by field, because several writers set `blocked` and `blockedReason` in one PATCH.
 *
 * - A PR is blocked when its `blocked` boolean is true.
 * - A task has no `blocked` field; it is blocked when `status === "blocked"`.
 * - A terminal new state (task `merged` / `cancelled`; PR `merged` / `closed`) closes an
 *   open episode and decides `endedBy` (`merged` / `cancelled`), even if a PR's
 *   `blocked` flag was left set.
 * - Otherwise a close is `human` when the change was an `unblock`, or the actor is a
 *   person (an email address), else `auto`. The harness records agents by id, the
 *   reaper with a null actor, and everything else not attributed as `system`, so
 *   an email is the one reliable "a person did this" signal on the recorded actor.
 * - A reason-text change while still blocked does nothing: the reason on the episode
 *   is the one at open.
 */

export type BlockEndedBy = "auto" | "human" | "merged" | "cancelled";

/** Task fields the decision reads. */
export interface TaskBlockState {
  status: string;
  blockedReason?: string | null;
}

/** PR fields the decision reads. */
export interface PrBlockState {
  blocked: boolean;
  blockedReason?: string | null;
  state?: string;
}

export type BlockSubjectState = TaskBlockState | PrBlockState;

export type EpisodeAction =
  | { action: "open" }
  | { action: "close"; endedBy: BlockEndedBy }
  | { action: "nothing" };

/** Methods whose writes are a person clearing the block. */
const HUMAN_METHODS: ReadonlySet<string> = new Set(["unblock"]);

function isPr(s: BlockSubjectState): s is PrBlockState {
  return typeof (s as PrBlockState).blocked === "boolean";
}

export function isBlocked(s: BlockSubjectState | null | undefined): boolean {
  if (!s) return false;
  return isPr(s) ? s.blocked : s.status === "blocked";
}

/** `merged` / `cancelled` when the new state is terminal, else null. */
function terminalEndedBy(s: BlockSubjectState): "merged" | "cancelled" | null {
  const v = isPr(s) ? s.state : s.status;
  if (v === "merged") return "merged";
  if (v === "cancelled" || v === "closed") return "cancelled";
  return null;
}

function isPerson(actor: string | null): boolean {
  return actor?.includes("@") ?? false;
}

export function episodeAction(
  before: BlockSubjectState | null,
  after: BlockSubjectState,
  method: string,
  actor: string | null,
): EpisodeAction {
  const wasBlocked = isBlocked(before);
  const terminal = terminalEndedBy(after);
  if (wasBlocked && terminal) return { action: "close", endedBy: terminal };
  const nowBlocked = isBlocked(after);
  if (!wasBlocked && nowBlocked) return { action: "open" };
  if (wasBlocked && !nowBlocked) {
    const human = HUMAN_METHODS.has(method) || isPerson(actor);
    return { action: "close", endedBy: human ? "human" : "auto" };
  }
  return { action: "nothing" };
}
