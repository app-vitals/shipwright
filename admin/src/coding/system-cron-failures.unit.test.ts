import { describe, expect, it } from "bun:test";
import {
  type BlockedSystemCronTask,
  cronFailures,
  NO_REASON,
} from "./system-cron-failures.ts";
import type { RepoRunSummary } from "./system-cron-runs.ts";

const task = (
  over: Partial<BlockedSystemCronTask> = {},
): BlockedSystemCronTask => ({
  repo: "acme/api",
  originRef: "error-patrol",
  blockedReason: "scan failed",
  blockedAt: "2026-11-20T10:00:00.000Z",
  ...over,
});

const run = (over: Partial<RepoRunSummary> = {}): RepoRunSummary => ({
  repo: "acme/api",
  outcome: "ok",
  finishedAt: "2026-11-21T10:00:00.000Z",
  commitSha: "abc1234",
  metrics: {},
  ...over,
});

describe("cronFailures", () => {
  it("counts only the given cron's tasks that name a repo", () => {
    expect(
      cronFailures("error-patrol", [
        task({ originRef: "other-cron" }),
        task({ repo: null }),
      ]),
    ).toEqual([]);
  });

  it("groups by repo case-insensitively: latest reason, earliest since", () => {
    expect(
      cronFailures("error-patrol", [
        task({ blockedReason: "first", blockedAt: "2026-11-18T10:00:00.000Z" }),
        task({
          repo: "Acme/API",
          blockedReason: "latest",
          blockedAt: "2026-11-20T10:00:00.000Z",
        }),
        task({ repo: "acme/web", blockedReason: "web" }),
      ]),
    ).toEqual([
      {
        repo: "Acme/API",
        reason: "latest",
        since: "2026-11-18T10:00:00.000Z",
      },
      { repo: "acme/web", reason: "web", since: "2026-11-20T10:00:00.000Z" },
    ]);
  });

  it("falls back to a fixed reason and a null since", () => {
    expect(
      cronFailures("error-patrol", [
        task({ blockedReason: "  ", blockedAt: null }),
      ]),
    ).toEqual([{ repo: "acme/api", reason: NO_REASON, since: null }]);
  });

  it("clears a repo whose latest run succeeded after the newest block", () => {
    for (const outcome of ["ok", "no_op"] as const)
      expect(
        cronFailures(
          "error-patrol",
          [task()],
          [run({ repo: "ACME/api", outcome })],
        ),
      ).toEqual([]);
  });

  it("keeps a repo failing on a failed, older or other-repo run", () => {
    for (const runs of [
      [run({ outcome: "failed" })],
      [run({ finishedAt: "2026-11-19T10:00:00.000Z" })],
      [run({ repo: "acme/web" })],
      [],
    ])
      expect(cronFailures("error-patrol", [task()], runs)).toHaveLength(1);
  });

  it("judges by the newest run when a repo has runs under two casings", () => {
    expect(
      cronFailures(
        "error-patrol",
        [task()],
        [
          run(),
          run({
            repo: "Acme/Api",
            outcome: "failed",
            finishedAt: "2026-11-22T10:00:00.000Z",
          }),
        ],
      ),
    ).toHaveLength(1);
  });

  it("is not cleared by a run when no block time is known", () => {
    expect(
      cronFailures("error-patrol", [task({ blockedAt: null })], [run()]),
    ).toHaveLength(1);
  });
});
