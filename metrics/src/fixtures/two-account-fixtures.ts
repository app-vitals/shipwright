/**
 * metrics/src/fixtures/two-account-fixtures.ts
 * Hand-built two-account data set (account-consistency-4.4). Both accounts
 * track `org/shared` (the same repo name under two accounts) and each has one
 * repo of its own. Counts are deliberately unequal per account so a ratio
 * recomputed from summed counts differs from the mean of the per-account
 * ratios:
 *
 *            ci first pass   clean first review
 *   acc-a    1 / 1  = 1.000   1 / 1 = 1.000
 *   acc-b    1 / 3  = 0.333   1 / 3 = 0.333
 *   all      2 / 4  = 0.500   2 / 4 = 0.500   (mean of ratios: 0.667 / 0.667)
 *
 * Additive: the default single-account fixtures and stand-in data set are
 * untouched. Dates are offsets from `anchor`, so everything sits inside 7d.
 */

import type {
  PrRecord,
  SystemCronRecord,
  TaskRecord,
} from "../lib/task-store-client.ts";
import type { StandInDataset } from "./task-store-standin.ts";

export const ACC_A = "acc-a";
export const ACC_B = "acc-b";
export const SHARED_REPO = "org/shared";

export type TwoAccountTask = TaskRecord & { accountId: string };
export type TwoAccountPr = PrRecord & { accountId: string };
export type TwoAccountCron = SystemCronRecord & { accountId: string };

export interface TwoAccountDataset {
  tasks: TwoAccountTask[];
  /** Cron-origin tasks, served only by the system-cron reads. */
  cronTasks: TwoAccountTask[];
  prs: TwoAccountPr[];
  systemCrons: TwoAccountCron[];
}

export function twoAccountDataset(anchor: string): TwoAccountDataset {
  const at = (hoursAgo: number) =>
    new Date(new Date(anchor).getTime() - hoursAgo * 3_600_000).toISOString();

  const task = (
    accountId: string,
    id: string,
    repo: string,
    over: Partial<TaskRecord> = {},
  ): TwoAccountTask =>
    ({
      id,
      status: "merged",
      session: "s",
      layer: "API",
      repo,
      hours: 2,
      complexity: 2,
      startedAt: at(30),
      completedAt: at(24),
      mergedAt: at(24),
      deployedAt: null,
      prCreatedAt: at(26),
      ciFixAttempts: 0,
      simplifyTotal: 0,
      model: "sonnet",
      effortLevel: null,
      coverageDelta: null,
      simplifyDry: 0,
      simplifyDeadCode: 0,
      simplifyNaming: 0,
      simplifyComplexity: 0,
      simplifyConsistency: 0,
      pr: null,
      source: "planning/two-account/PLAN.md",
      originKind: "document",
      originRef: "doc-1",
      createdAt: at(40),
      accountId,
      ...over,
    }) as TwoAccountTask;

  const pr = (
    accountId: string,
    prNumber: number,
    repo: string,
    over: Partial<PrRecord> = {},
  ): TwoAccountPr =>
    ({
      id: `pr-${accountId}-${prNumber}`,
      repo,
      prNumber,
      reviewState: "approved",
      state: "merged",
      origin: "shipwright",
      authorLogin: "bot",
      headRef: `feat/${prNumber}`,
      title: `Change ${prNumber}`,
      createdAt: at(26),
      prCreatedAt: at(26),
      mergedAt: at(24),
      reviewCycles: 1,
      patchCycles: 0,
      commitCount: 2,
      commitsDocsRefresh: 0,
      commitsReviewPatch: 0,
      commitsCiFix: 0,
      commitsImplementation: 2,
      accountId,
      ...over,
    }) as TwoAccountPr;

  // Same feature prefix ("TA") in both accounts, distinct ids and PR numbers.
  const tasks = [
    task(ACC_A, "TA-1.1", SHARED_REPO, { pr: 1 }),
    task(ACC_A, "TA-1.2", "org/only-a", {
      status: "blocked",
      completedAt: null,
    }),
    task(ACC_B, "TA-2.1", SHARED_REPO, { pr: 11, ciFixAttempts: 0 }),
    task(ACC_B, "TA-2.2", SHARED_REPO, { pr: 12, ciFixAttempts: 1 }),
    task(ACC_B, "TA-2.3", "org/only-b", { pr: 13, ciFixAttempts: 2 }),
    task(ACC_B, "TA-3.1", SHARED_REPO, {
      status: "blocked",
      completedAt: null,
      pr: 14,
    }),
  ];

  const prs = [
    pr(ACC_A, 1, SHARED_REPO),
    pr(ACC_A, 2, "org/only-a", {
      reviewState: "pending",
      state: "open",
      mergedAt: null,
    }),
    pr(ACC_B, 11, SHARED_REPO),
    pr(ACC_B, 12, SHARED_REPO, { origin: "ci" }),
    pr(ACC_B, 13, "org/only-b", { origin: "human" }),
    pr(ACC_B, 14, SHARED_REPO, {
      reviewState: "posted",
      state: "open",
      mergedAt: null,
    }),
    // Reviewed Shipwright merges that needed a patch cycle (not clean).
    pr(ACC_B, 15, "org/only-b", { reviewCycles: 2, patchCycles: 1 }),
    pr(ACC_B, 16, "org/only-b", { reviewCycles: 1, patchCycles: 2 }),
  ];

  const systemCrons: TwoAccountCron[] = [
    {
      id: "cron-a",
      accountId: ACC_A,
      name: "Cron A",
      schedule: "0 7 * * *",
      enabled: true,
    },
    {
      id: "cron-b",
      accountId: ACC_B,
      name: "Cron B",
      schedule: "0 8 * * *",
      enabled: true,
    },
    // The same cron id registered in both accounts (SCPA-4.1).
    {
      id: "cron-shared",
      accountId: ACC_A,
      name: "Cron shared",
      schedule: "0 9 * * *",
      enabled: true,
    },
    {
      id: "cron-shared",
      accountId: ACC_B,
      name: "Cron shared",
      schedule: "0 9 * * *",
      enabled: true,
    },
  ];

  // SC-<cronId>-<slot>-<owner>-<name>; one slot per task, merged → shipped.
  const cronTask = (
    accountId: string,
    cronId: string,
    slot: string,
    repo: string,
  ) =>
    task(accountId, `SC-${cronId}-${slot}-o-n`, repo, {
      source: "system-cron",
      originKind: "cron",
      originRef: cronId,
      createdAt: at(10),
    });
  const cronTasks = [
    cronTask(ACC_A, "cron-a", "20260610T000000Z", SHARED_REPO),
    cronTask(ACC_B, "cron-b", "20260610T000000Z", SHARED_REPO),
    cronTask(ACC_B, "cron-b", "20260610T060000Z", "org/only-b"),
    cronTask(ACC_A, "cron-shared", "20260610T010000Z", SHARED_REPO),
    cronTask(ACC_B, "cron-shared", "20260610T020000Z", SHARED_REPO),
    cronTask(ACC_B, "cron-shared", "20260610T030000Z", SHARED_REPO),
  ];

  return { tasks, cronTasks, prs, systemCrons };
}

/** The tasks/PRs as a task-store stand-in data set (adds `updatedAt`). */
export function twoAccountStandInDataset(anchor: string): StandInDataset {
  const d = twoAccountDataset(anchor);
  const stamp = <T extends { createdAt?: string | null }>(r: T) => ({
    ...r,
    updatedAt:
      (r as { mergedAt?: string | null }).mergedAt ?? r.createdAt ?? anchor,
  });
  return {
    tasks: d.tasks.map(stamp) as unknown as StandInDataset["tasks"],
    prs: d.prs.map(stamp) as unknown as StandInDataset["prs"],
  };
}
