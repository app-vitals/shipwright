import { describe, expect, it } from "bun:test";
import {
  decideStaleness,
  isDailySchedule,
  main,
  type WorkflowListedRun,
} from "./workflow-staleness.ts";

const clock = { now: () => new Date("2027-01-10T12:00:00Z") };

const scheduled = (...crons: string[]) =>
  `on:\n  schedule:\n${crons.map((c) => `    - cron: "${c}"`).join("\n")}\njobs: {}\n`;

const DAILY = scheduled("0 6 * * *");
const WEEKLY = scheduled("0 6 * * 1");

const run = (
  createdAt: string,
  conclusion = "success",
  status = "completed",
): WorkflowListedRun => ({ createdAt, conclusion, status });

const decide = (runs: unknown, workflow = DAILY) =>
  decideStaleness({ runs, workflow, clock });

describe("isDailySchedule", () => {
  for (const cron of [
    "0 6 * * *",
    "*/15 * * * *",
    "0 * * * *",
    "0 6,18 * * *",
    "0 6 */1 * *",
    "0 6 1-31 * *",
    "0 6 * * 0-6",
    "0 6 * * SUN-SAT",
    "0 6 * 1-12 *",
  ]) {
    it(`counts "${cron}" as daily`, () => {
      expect(isDailySchedule(scheduled(cron))).toBe(true);
    });
  }

  for (const cron of [
    "0 6 * * 1", // weekly
    "0 6 * * 1-5", // weekdays only
    "0 * * * 1-5", // hourly, weekdays only
    "0 6 1 * *", // monthly
    "0 6 */2 * *", // every other day
    "0 6 * 1 *", // January only
    "0 6 * *", // four fields
    "0 6 * * funday",
  ]) {
    it(`does not count "${cron}" as daily`, () => {
      expect(isDailySchedule(scheduled(cron))).toBe(false);
    });
  }

  it("joins the weekdays of several cron entries", () => {
    expect(isDailySchedule(scheduled("0 6 * * 1-5", "0 8 * * sat,sun"))).toBe(
      true,
    );
  });

  it("is false without a readable schedule", () => {
    expect(isDailySchedule("on: push\n")).toBe(false);
    expect(isDailySchedule("on: [push, workflow_dispatch]\n")).toBe(false);
    expect(isDailySchedule("{ not: [yaml")).toBe(false);
  });
});

describe("decideStaleness", () => {
  it("is stale when the latest completed run failed, even after a fresh success", () => {
    for (const conclusion of ["failure", "timed_out", "startup_failure"]) {
      const result = decide([
        run("2027-01-10T06:00:00Z", conclusion),
        run("2027-01-09T06:00:00Z"),
      ]);
      expect(result.status).toBe("stale");
      expect(result.reason).toContain("latest completed");
    }
  });

  it("picks the latest run by createdAt, not by listing order", () => {
    const result = decide([
      run("2027-01-09T06:00:00Z", "failure"),
      run("2027-01-10T06:00:00Z"),
    ]);
    expect(result.status).toBe("fresh");
  });

  it("ignores runs that have not completed", () => {
    const result = decide([
      run("2027-01-10T11:00:00Z", "", "in_progress"),
      run("2027-01-09T06:00:00Z"),
    ]);
    expect(result.status).toBe("fresh");
  });

  it("is stale with no completed successful run", () => {
    for (const runs of [[], [run("2027-01-10T06:00:00Z", "cancelled")]]) {
      const result = decide(runs);
      expect(result.status).toBe("stale");
      expect(result.reason).toContain("no completed successful");
    }
  });

  it("gives a daily schedule 3 days", () => {
    expect(decide([run("2027-01-07T12:00:00Z")]).status).toBe("fresh");
    const stale = decide([run("2027-01-07T11:59:59Z")]);
    expect(stale.status).toBe("stale");
    expect(stale.reason).toContain("3 days");
    expect(stale.thresholdDays).toBe(3);
  });

  it("gives other schedules 14 days", () => {
    expect(decide([run("2026-12-27T12:00:00Z")], WEEKLY).status).toBe("fresh");
    const stale = decide([run("2026-12-27T11:59:59Z")], WEEKLY);
    expect(stale.status).toBe("stale");
    expect(stale.reason).toContain("14 days");
    expect(stale.thresholdDays).toBe(14);
  });

  it("is unknown when the listing cannot be read", () => {
    for (const runs of [
      undefined,
      { message: "Not Found" },
      [{ conclusion: "success" }],
      [run("yesterday")],
    ]) {
      expect(decide(runs).status).toBe("unknown");
    }
  });
});

describe("main", () => {
  const cli = (argv: string[], files: Record<string, string>) => {
    const out: string[] = [];
    const errors: string[] = [];
    const code = main(argv, {
      clock,
      read: (path) => {
        const text = files[path];
        if (text === undefined) throw new Error(`no file ${path}`);
        return text;
      },
      log: (l) => out.push(l),
      error: (l) => errors.push(l),
    });
    return { code, errors, result: out[0] ? JSON.parse(out[0]) : undefined };
  };

  const listing = (...runs: WorkflowListedRun[]) => JSON.stringify(runs);
  const argv = ["--workflow", "w.yml", "--runs", "a.json", "--runs", "b.json"];

  it("reads every --runs listing together", () => {
    const { code, result } = cli(argv, {
      "w.yml": DAILY,
      "a.json": listing(run("2027-01-10T06:00:00Z", "cancelled")),
      "b.json": listing(run("2027-01-09T06:00:00Z")),
    });
    expect(code).toBe(0);
    expect(result.status).toBe("fresh");
  });

  it("is unknown when any listing or the workflow is unreadable", () => {
    const good = listing(run("2027-01-09T06:00:00Z", "failure"));
    for (const files of [
      { "w.yml": DAILY, "a.json": good, "b.json": "" },
      { "w.yml": DAILY, "a.json": good },
      { "a.json": good, "b.json": good },
    ] as Record<string, string>[]) {
      const { code, result } = cli(argv, files);
      expect(code).toBe(0);
      expect(result.status).toBe("unknown");
    }
  });

  it("exits 2 on a usage error", () => {
    for (const bad of [[], ["--workflow", "w.yml"], ["--nope"]]) {
      const { code, errors } = cli(bad, {});
      expect(code).toBe(2);
      expect(errors[0]).toContain("usage:");
    }
  });
});
