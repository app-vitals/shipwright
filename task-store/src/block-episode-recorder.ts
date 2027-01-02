/**
 * task-store/src/block-episode-recorder.ts
 *
 * Wires block episodes into TaskService, PullRequestService and StaleClaimReaper
 * (pipeline-friction 1.3) through one optional after-commit callback,
 * `onTransition(before, after, method, actor, write)`. No registry, no event bus:
 * the episode recorder below is the only implementation. `write` says which block
 * fields the write set, and is required so no caller can drop a reason by default.
 *
 * `fireTransition` is the single place a callback is invoked. It runs after the
 * update has committed, never inside the database transaction, and swallows (and
 * logs as a warning) anything the callback throws, so the update path never
 * depends on it.
 *
 * Each opened episode stores the writing method, and in `report` mode how its
 * reason arrived (`reasonSource`); `off` stores no source (block-reasons 5.1).
 * Neither mode refuses a write.
 */

import {
  type BlockReasonRequiredMode,
  type BlockWrite,
  type EpisodeAction,
  episodeAction,
  openingReason,
  reasonSourceFor,
} from "./block-episode.ts";
import {
  BlockEpisodeService,
  type BlockSubjectKindName,
} from "./block-episode-service.ts";
import type { PullRequest, Task } from "./index.ts";
import type { PrismaClient } from "./prisma-client.ts";

export type TransitionCallback<T> = (
  before: T | null,
  after: T,
  method: string,
  actor: string | null,
  write: BlockWrite,
) => void | Promise<void>;

/** Call `cb` and log, never throw, on failure. A missing callback is a no-op. */
export async function fireTransition<T>(
  cb: TransitionCallback<T> | undefined,
  before: T | null,
  after: T,
  method: string,
  actor: string | null,
  write: BlockWrite,
): Promise<void> {
  if (!cb) return;
  try {
    await cb(before, after, method, actor, write);
  } catch (err: unknown) {
    console.warn(
      "[task-store] onTransition callback failed for %s (the update is committed):",
      method,
      err,
    );
  }
}

interface BlockSubject {
  id: string;
  accountId: string;
  repo: string | null;
  blockedReason: string | null;
  blockedReasonCode: string | null;
  hitl?: boolean | null;
}

async function record(
  svc: BlockEpisodeService,
  kind: BlockSubjectKindName,
  subject: BlockSubject,
  decision: EpisodeAction,
  writer: { method: string; actor: string | null },
  write: BlockWrite,
  mode: BlockReasonRequiredMode,
): Promise<void> {
  if (decision.action === "open") {
    const reason = openingReason(subject, write);
    await svc.open({
      accountId: subject.accountId,
      subjectKind: kind,
      subjectId: subject.id,
      repo: subject.repo ?? "",
      ...reason,
      reasonSource:
        mode === "off"
          ? null
          : reasonSourceFor(reason.reasonText, reason.reasonCode),
      startedMethod: writer.method,
      hitl: subject.hitl ?? false,
    });
  } else if (decision.action === "close") {
    await svc.close(subject.accountId, kind, subject.id, {
      endedBy: decision.endedBy,
      ...writer,
    });
  }
}

/** The episode recorder: one callback per service, both backed by the same table. */
export function createBlockEpisodeRecorder(
  prisma: PrismaClient,
  blockReasonRequired: BlockReasonRequiredMode = "report",
): {
  task: TransitionCallback<Task>;
  pr: TransitionCallback<PullRequest>;
} {
  const svc = new BlockEpisodeService(prisma);
  return {
    task: (before, after, method, actor, write) =>
      record(
        svc,
        "task",
        after,
        episodeAction(before, after, method, actor),
        { method, actor },
        write,
        blockReasonRequired,
      ),
    pr: (before, after, method, actor, write) =>
      record(
        svc,
        "pull_request",
        after,
        episodeAction(before, after, method, actor),
        { method, actor },
        write,
        blockReasonRequired,
      ),
  };
}
