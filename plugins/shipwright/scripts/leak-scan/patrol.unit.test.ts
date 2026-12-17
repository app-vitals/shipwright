import { describe, expect, it } from "bun:test";
import {
  buildRuleTaskPayload,
  buildSecretMap,
  buildTaskPayload,
  dedup,
  dedupRuleFindings,
  groupFindings,
  isActiveRuleTask,
  type LeakGroup,
  type LeakMetadata,
  pickSince,
} from "./patrol.ts";

const A = "synthetic-alpha-Value-9876543210";

describe("buildSecretMap", () => {
  it("keeps only secretKeys, drops short and low-entropy values", () => {
    const env = {
      KEY_A: A,
      KEY_B: "abc",
      KEY_C: "aaaaaaaaaaaa",
      PLAIN: A,
      MISSING_OK: undefined,
    };
    expect(buildSecretMap(env, ["KEY_A", "KEY_B", "KEY_C", "NOPE"])).toEqual({
      KEY_A: A,
    });
  });
});

describe("groupFindings", () => {
  it("groups per var with earliest timestamp and unique sorted sessions", () => {
    const f = (
      envVar: string,
      sessionId: string,
      timestamp: string | null,
    ) => ({ envVar, sessionId, file: "x", line: 1, timestamp });
    const groups = groupFindings(
      [
        f("B", "s2", "2026-02-02T00:00:00Z"),
        f("B", "s1", "2026-02-01T00:00:00Z"),
        f("B", "s1", null),
        f("A", "s3", null),
      ],
      "2026-03-01T00:00:00Z",
    );
    expect(groups).toEqual([
      { envVar: "A", firstSeen: "2026-03-01T00:00:00Z", sessions: ["s3"] },
      {
        envVar: "B",
        firstSeen: "2026-02-01T00:00:00Z",
        sessions: ["s1", "s2"],
      },
    ]);
  });
});

describe("dedup", () => {
  const groups: LeakGroup[] = [
    { envVar: "KEY_A", firstSeen: "t", sessions: ["s"] },
    { envVar: "KEY_B", firstSeen: "t", sessions: ["s"] },
  ];
  const task = (envVar: string, status: string, agentId = "agent-1") => ({
    status,
    metadata: { leakPatrol: { agentId, envVar } },
  });

  it("skips a var with an active task", () => {
    for (const status of ["pending", "in_progress", "blocked"]) {
      const r = dedup(groups, [task("KEY_A", status)], "agent-1");
      expect(r.skipped.map((g) => g.envVar)).toEqual(["KEY_A"]);
      expect(r.toFile.map((g) => g.envVar)).toEqual(["KEY_B"]);
    }
  });

  it("files a new task when the prior one is closed/done/cancelled", () => {
    for (const status of ["closed", "done", "cancelled"]) {
      const r = dedup(groups, [task("KEY_A", status)], "agent-1");
      expect(r.toFile.map((g) => g.envVar)).toEqual(["KEY_A", "KEY_B"]);
    }
  });

  it("ignores other agents' tasks and tasks without leakPatrol metadata", () => {
    const r = dedup(
      groups,
      [
        task("KEY_A", "pending", "agent-2"),
        { status: "pending", metadata: null },
      ],
      "agent-1",
    );
    expect(r.skipped).toEqual([]);
  });
});

describe("buildTaskPayload", () => {
  const p = buildTaskPayload(
    {
      envVar: "KEY_A",
      firstSeen: "2026-02-01T00:00:00Z",
      sessions: ["s1", "s2"],
    },
    {
      agentId: "Agent-1",
      cronId: "leak-patrol",
      now: "2026-03-01T10:20:30.000Z",
    },
  );

  it("is a HITL task with metadata.leakPatrol", () => {
    expect(p.hitl).toBe(true);
    expect(p.repo).toBeNull();
    expect(p.assignee).toBe("Agent-1");
    expect(p.source).toBe("leak-scan");
    expect(p.originRef).toBe("leak-patrol");
    expect(p.id).toBe("leak-agent-1-key-a-20260301102030");
    expect(p.metadata).toEqual({
      leakPatrol: {
        agentId: "Agent-1",
        envVar: "KEY_A",
        firstSeen: "2026-02-01T00:00:00Z",
        sessions: ["s1", "s2"],
      },
    });
  });

  it("has a Human steps section pointing at the rotate command", () => {
    const d = p.description as string;
    expect(d).toContain("## Human steps");
    expect(d).toContain(`rotate-leaked-key ${p.id}`);
  });
});

describe("pickSince", () => {
  const run = (startedAt: unknown, outcome = "completed", skipped = false) => ({
    startedAt,
    outcome,
    skipped,
  });

  it("is undefined on the first run", () => {
    expect(pickSince([])).toBeUndefined();
  });

  it("uses the newest completed non-skipped run's startedAt", () => {
    expect(
      pickSince([
        run("2026-02-01T00:00:00Z"),
        run("2026-02-03T00:00:00Z"),
        run("2026-02-02T00:00:00Z"),
      ]),
    ).toBe("2026-02-03T00:00:00Z");
  });

  it("ignores failed, running, skipped and unparsable runs", () => {
    expect(
      pickSince([
        run("2026-02-01T00:00:00Z"),
        run("2026-02-05T00:00:00Z", "failed"),
        run("2026-02-06T00:00:00Z", "running"),
        run("2026-02-07T00:00:00Z", "completed", true),
        run("garbage"),
        run(undefined),
      ]),
    ).toBe("2026-02-01T00:00:00Z");
  });

  it("is undefined when only failed runs exist", () => {
    expect(pickSince([run("2026-02-05T00:00:00Z", "failed")])).toBeUndefined();
  });
});

describe("isActiveRuleTask", () => {
  const task = (rule: string | undefined, status: string, agentId = "agent-1") => ({
    status,
    metadata: { leakPatrol: { agentId, rule } },
  });
  it("is true for a pending/in_progress/blocked task of the same rule and agent", () => {
    for (const status of ["pending", "in_progress", "blocked"])
      expect(isActiveRuleTask(task("github-pat", status), "agent-1", "github-pat")).toBe(true);
  });
  it("is false once the task is done, closed or cancelled", () => {
    for (const status of ["done", "closed", "cancelled"])
      expect(isActiveRuleTask(task("github-pat", status), "agent-1", "github-pat")).toBe(false);
  });
  it("is false for another agent, another rule or an env-var task", () => {
    expect(isActiveRuleTask(task("github-pat", "pending", "agent-2"), "agent-1", "github-pat")).toBe(false);
    expect(isActiveRuleTask(task("aws-access-token", "pending"), "agent-1", "github-pat")).toBe(false);
    expect(isActiveRuleTask(task(undefined, "pending"), "agent-1", "github-pat")).toBe(false);
    expect(isActiveRuleTask({ status: "pending" }, "agent-1", "github-pat")).toBe(false);
  });
});

describe("dedupRuleFindings", () => {
  const f = (rule: string, file: string, line: number) => ({
    rule,
    file,
    line,
    sessionId: file.replace(/\.jsonl$/, ""),
  });
  const task = (
    rule: string,
    locations: { file: string; line: number }[],
    status = "pending",
    agentId = "agent-1",
  ) => ({ status, metadata: { leakPatrol: { agentId, rule, locations } } });

  it("skips a location already listed by an active task of the same rule", () => {
    const r = dedupRuleFindings(
      [f("github-pat", "s1.jsonl", 3)],
      [task("github-pat", [{ file: "s1.jsonl", line: 3 }])],
      "agent-1",
    );
    expect(r.toFile).toEqual([]);
    expect(r.skipped).toEqual(["github-pat"]);
  });

  it("files a new location of an active rule, carrying only the new location", () => {
    const r = dedupRuleFindings(
      [f("github-pat", "s1.jsonl", 3), f("github-pat", "s2.jsonl", 7)],
      [task("github-pat", [{ file: "s1.jsonl", line: 3 }])],
      "agent-1",
    );
    expect(r.toFile).toEqual([
      {
        rule: "github-pat",
        sessions: ["s2"],
        locations: [{ file: "s2.jsonl", line: 7 }],
      },
    ]);
    expect(r.skipped).toEqual([]);
  });

  it("ignores closed tasks, other agents and other rules at the same location", () => {
    const loc = [{ file: "s1.jsonl", line: 3 }];
    const r = dedupRuleFindings(
      [f("github-pat", "s1.jsonl", 3)],
      [
        task("github-pat", loc, "done"),
        task("github-pat", loc, "pending", "agent-2"),
        task("aws-access-token", loc),
      ],
      "agent-1",
    );
    expect(r.toFile.map((g) => g.rule)).toEqual(["github-pat"]);
    expect(r.skipped).toEqual([]);
  });
});

describe("buildRuleTaskPayload", () => {
  it("keeps every location past 20 so dedup covers them all next run", () => {
    const findings = Array.from({ length: 30 }, (_, i) => ({
      rule: "github-pat",
      file: "s1.jsonl",
      line: i + 1,
      sessionId: "s1",
    }));
    const [group] = dedupRuleFindings(findings, [], "agent-1").toFile;
    const payload = buildRuleTaskPayload(group as never, {
      agentId: "agent-1",
      cronId: "leak-patrol",
      now: "2026-03-01T00:00:00Z",
    });
    const meta = (payload.metadata as { leakPatrol: LeakMetadata }).leakPatrol;
    expect(meta.locations).toHaveLength(30);
    expect(payload.description as string).toContain("- s1.jsonl:30");
    const next = dedupRuleFindings(
      findings,
      [{ status: "pending", metadata: { leakPatrol: meta } }],
      "agent-1",
    );
    expect(next.toFile).toEqual([]);
    expect(next.skipped).toEqual(["github-pat"]);
  });
});
