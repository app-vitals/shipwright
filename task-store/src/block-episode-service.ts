/**
 * task-store/src/block-episode-service.ts
 *
 * Opens and closes block episodes (pipeline-friction 1.2). Storage only: callers
 * decide when to open or close with `episodeAction` (block-episode.ts). Not wired
 * into TaskService / PullRequestService here; failure handling of the writes
 * belongs to the wiring task.
 *
 * Reason code, resolver and group key come from reason-code.ts. Duration is never
 * stored; use `episodeDurationMs` on read.
 */

import type { BlockEndedBy } from "./block-episode.ts";
import type { PrismaClient } from "./prisma-client.ts";
import {
  deriveReasonCode,
  parseMainRedGroupKey,
  resolverFor,
} from "./reason-code.ts";

type Db = Pick<PrismaClient, "blockEpisode">;

export type BlockSubjectKindName = "task" | "pull_request";

export interface OpenEpisodeInput {
  accountId: string;
  subjectKind: BlockSubjectKindName;
  subjectId: string;
  repo: string;
  /** Raw block reason text; blank or null is stored with code `none`. */
  reasonText?: string | null;
  /** Explicit code from the writer; wins over parsing the text. */
  reasonCode?: string | null;
  /** Check name when the caller knows it; otherwise derived from the text. */
  checkName?: string | null;
  /** The record's `hitl` flag at the moment it blocked. */
  hitl: boolean;
  at?: Date;
}

export interface BlockEpisodeRow {
  id: string;
  accountId: string;
  subjectKind: BlockSubjectKindName;
  subjectId: string;
  repo: string;
  reasonCode: string;
  reasonText: string | null;
  checkName: string | null;
  resolver: string;
  hitl: boolean;
  groupKey: string | null;
  startTime: Date;
  endTime: Date | null;
  endedBy: BlockEndedBy | null;
}

/** Group key for a `main_red` block: base commit plus failing check. */
export function mainRedGroupKey(baseCommit: string, check: string): string {
  return `main_red:${baseCommit}:${check}`;
}

/** The check a reason text names: the `main_red` signature, else a trailing `(check)`. */
export function deriveCheckName(
  text: string | null | undefined,
): string | null {
  const key = parseMainRedGroupKey(text);
  if (key) return key.check;
  const m = /\(([^()\s][^()]*)\)\s*$/.exec((text ?? "").trim());
  return m ? (m[1] as string) : null;
}

/** End minus start in ms; null while the episode is open. Computed on read. */
export function episodeDurationMs(e: {
  startTime: Date;
  endTime: Date | null;
}): number | null {
  return e.endTime ? e.endTime.getTime() - e.startTime.getTime() : null;
}

export class BlockEpisodeService {
  constructor(private readonly prisma: Db) {}

  /**
   * Open an episode. If the subject already has an open one it is returned
   * unchanged, so a replayed open never double-counts.
   */
  async open(input: OpenEpisodeInput): Promise<BlockEpisodeRow> {
    const existing = await this.findOpen(
      input.accountId,
      input.subjectKind,
      input.subjectId,
    );
    if (existing) return existing;
    const text = input.reasonText ?? null;
    const reasonCode = deriveReasonCode(text, input.reasonCode);
    const mainRed =
      reasonCode === "main_red" ? parseMainRedGroupKey(text) : null;
    const row = await this.prisma.blockEpisode.create({
      data: {
        accountId: input.accountId,
        subjectKind: input.subjectKind,
        subjectId: input.subjectId,
        repo: input.repo,
        reasonCode,
        reasonText: text,
        checkName: input.checkName ?? deriveCheckName(text),
        resolver: resolverFor(reasonCode),
        hitl: input.hitl,
        groupKey: mainRed
          ? mainRedGroupKey(mainRed.baseCommit, mainRed.check)
          : null,
        startTime: input.at ?? new Date(),
      },
    });
    return row as BlockEpisodeRow;
  }

  /**
   * Close the subject's open episode. A subject with no open episode (blocked
   * before the migration, or already closed) is a no-op: returns 0, never throws.
   */
  async close(
    accountId: string,
    subjectKind: BlockSubjectKindName,
    subjectId: string,
    endedBy: BlockEndedBy,
    at: Date = new Date(),
  ): Promise<number> {
    const r = await this.prisma.blockEpisode.updateMany({
      where: { accountId, subjectKind, subjectId, endTime: null },
      data: { endTime: at, endedBy },
    });
    return r.count;
  }

  async findOpen(
    accountId: string,
    subjectKind: BlockSubjectKindName,
    subjectId: string,
  ): Promise<BlockEpisodeRow | null> {
    const row = await this.prisma.blockEpisode.findFirst({
      where: { accountId, subjectKind, subjectId, endTime: null },
      orderBy: { startTime: "desc" },
    });
    return row as BlockEpisodeRow | null;
  }

  /** All episodes for a subject, oldest first. */
  async listForSubject(
    accountId: string,
    subjectKind: BlockSubjectKindName,
    subjectId: string,
  ): Promise<BlockEpisodeRow[]> {
    const rows = await this.prisma.blockEpisode.findMany({
      where: { accountId, subjectKind, subjectId },
      orderBy: { startTime: "asc" },
    });
    return rows as BlockEpisodeRow[];
  }
}
