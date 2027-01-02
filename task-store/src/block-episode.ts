/**
 * task-store/src/block-episode.ts
 *
 * Pure open/close decision for block episodes (pipeline-friction Feature 1), and how
 * an opening reason arrived (block-reasons 5.1). No I/O.
 *
 * An episode opens when a task or PR record becomes blocked and closes when it stops
 * being blocked. The decision is made from the combined before/after change, never
 * field by field, because several writers set `blocked` and `blockedReason` in one PATCH.
 *
 * - A PR is blocked when its `blocked` boolean is true.
 * - A task has no `blocked` field; it is blocked when `status === "blocked"`.
 * How an open episode closes, first match wins:
 * - The block is cleared by an `unblock`: `human`, even when the record goes back to a
 *   terminal status.
 * - The new state is terminal (task `merged` / `cancelled`; PR `merged` / `closed`) and
 *   this write either moved the record into it (even if a PR's `blocked` flag was left
 *   set) or cleared the block: `merged` / `cancelled`.
 * - The block is cleared: `human` when the actor is a person (an email address), else
 *   `auto`. The harness records agents by id, the reaper with a null actor, and
 *   everything else not attributed as `system`, so an email is the one reliable
 *   "a person did this" signal on the recorded actor.
 * A write that leaves an already-terminal record blocked does nothing, so a block set
 * after a merge stays open. A reason-text change while still blocked does nothing: the
 * reason on the episode is the one at open.
 *
 * The opening reason is only what the entering write set (`openingReason`): a record can
 * still hold the text of an earlier block.
 */

import { deriveReasonCode, NONE, UNCLASSIFIED } from "./reason-code.ts";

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

/**
 * Which block fields a write set. Recorded per write rather than compared before and
 * after: a re-block with identical text is not leftover text.
 */
export interface BlockWrite {
  reason: boolean;
  reasonCode: boolean;
}

/** A write that sets no block field. */
export const NO_BLOCK_WRITE: BlockWrite = { reason: false, reasonCode: false };

/** The `BlockWrite` of a write's data; `undefined` means the field is not written. */
export function blockWrite(data: object): BlockWrite {
  const d = data as { blockedReason?: unknown; blockedReasonCode?: unknown };
  return {
    reason: d.blockedReason !== undefined,
    reasonCode: d.blockedReasonCode !== undefined,
  };
}

/** The reason and code an episode opens with: what the entering write set, else null. */
export function openingReason(
  record: {
    blockedReason: string | null;
    blockedReasonCode: string | null;
  },
  write: BlockWrite,
): { reasonText: string | null; reasonCode: string | null } {
  return {
    reasonText: write.reason ? record.blockedReason : null,
    reasonCode: write.reasonCode ? record.blockedReasonCode : null,
  };
}

/**
 * How an opening reason arrived: `sent` when the entering write set a code, `parsed`
 * when the code came from the text, `missing` when the text was blank or matched
 * nothing.
 */
export type ReasonSource = "sent" | "parsed" | "missing";

/** Takes the reason and code of `openingReason`, so a leftover code is never `sent`. */
export function reasonSourceFor(
  reasonText: string | null,
  reasonCode: string | null,
): ReasonSource {
  if (reasonCode?.trim()) return "sent";
  const derived = deriveReasonCode(reasonText);
  return derived === NONE || derived === UNCLASSIFIED ? "missing" : "parsed";
}

export const BLOCK_REASON_REQUIRED_ENV = "SHIPWRIGHT_BLOCK_REASON_REQUIRED";

/** Report only: neither mode refuses a write. */
export type BlockReasonRequiredMode = "off" | "report";

/** Unset or blank is `report`; any other unknown value warns and is `report`. */
export function resolveBlockReasonRequired(
  raw: string | undefined,
  warn: (message: string) => void = console.warn,
): BlockReasonRequiredMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "off" || v === "report") return v;
  if (v !== "") {
    warn(
      `[task-store] ${BLOCK_REASON_REQUIRED_ENV}="${raw}" is not "off" or "report"; using "report"`,
    );
  }
  return "report";
}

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
  const nowBlocked = isBlocked(after);
  if (!isBlocked(before)) {
    return nowBlocked ? { action: "open" } : { action: "nothing" };
  }
  const cleared = !nowBlocked;
  if (cleared && method === "unblock") {
    return { action: "close", endedBy: "human" };
  }
  const terminal = terminalEndedBy(after);
  const moved = terminal !== terminalEndedBy(before as BlockSubjectState);
  if (terminal && (moved || cleared)) {
    return { action: "close", endedBy: terminal };
  }
  if (cleared) {
    return { action: "close", endedBy: isPerson(actor) ? "human" : "auto" };
  }
  return { action: "nothing" };
}
