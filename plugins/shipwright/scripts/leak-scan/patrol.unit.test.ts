import { describe, expect, it } from "bun:test";
import { type GitleaksFinding, groupByRule } from "./gitleaks.ts";
import {
  buildRuleTaskPayload,
  buildRuleTaskUpdate,
  buildSecretMap,
  buildTaskPayload,
  dedup,
  dedupRuleFindings,
  dropIgnoredRules,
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
  it("groups per var with earliest timestamp and unique sessions, newest first", () => {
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
        sessions: ["s2", "s1"],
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
        sessionCount: 2,
        sessions: ["s1", "s2"],
      },
    });
  });

  it("stores the session total and only the 20 most recent sessions", () => {
    const [group] = groupFindings(
      Array.from({ length: 100_000 }, (_, i) => ({
        envVar: "KEY_A",
        sessionId: `sess-${i}`,
        file: "x",
        line: 1,
        timestamp: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
      })),
      "2026-03-01T00:00:00Z",
    );
    const big = buildTaskPayload(group as LeakGroup, {
      agentId: "agent-1",
      cronId: "leak-patrol",
      now: "2026-03-01T00:00:00Z",
    });
    const meta = (big.metadata as { leakPatrol: LeakMetadata }).leakPatrol;
    expect(meta.sessionCount).toBe(100_000);
    expect(meta.sessions).toHaveLength(20);
    expect(meta.sessions[0]).toBe("sess-99999");
    expect(big.description as string).toContain("100000");
    expect(JSON.stringify(big).length).toBeLessThan(5_000);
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

const OPTS = {
  agentId: "agent-1",
  cronId: "leak-patrol",
  now: "2026-03-01T00:00:00.000Z",
};
const finding = (
  rule: string,
  file: string,
  line: number,
  timestamp: string | null = null,
): GitleaksFinding => ({
  rule,
  file,
  line,
  timestamp,
  sessionId: file.replace(/\.jsonl$/, ""),
});
const ruleTask = (
  leakPatrol: Partial<LeakMetadata>,
  { id = "t1", status = "pending", createdAt = "2026-02-01T00:00:00Z" } = {},
) => ({
  id,
  status,
  createdAt,
  metadata: {
    leakPatrol: { agentId: "agent-1", rule: "github-pat", ...leakPatrol },
  },
});
const metaOf = (p: Record<string, unknown>) =>
  (p.metadata as { leakPatrol: LeakMetadata }).leakPatrol;

describe("dropIgnoredRules", () => {
  it("drops generic-api-key matches, counts them and keeps specific rules", () => {
    const r = dropIgnoredRules([
      finding("generic-api-key", "s1.jsonl", 1),
      finding("github-pat", "s1.jsonl", 2),
      finding("generic-api-key", "s2.jsonl", 3),
    ]);
    expect(r.ignored).toBe(2);
    expect(r.kept.map((f) => f.rule)).toEqual(["github-pat"]);
  });
});

describe("dedupRuleFindings", () => {
  const lastSeen = "2026-02-10T00:00:00Z";
  const stored = {
    lastSeen,
    locations: [{ file: "s1.jsonl", line: 3 }],
  };

  it("updates the open task instead of filing a second one", () => {
    const r = dedupRuleFindings(
      [finding("github-pat", "s2.jsonl", 7, "2026-02-20T00:00:00Z")],
      [ruleTask(stored)],
      "agent-1",
    );
    expect(r.toFile).toEqual([]);
    expect(r.skipped).toEqual([]);
    expect(r.toUpdate.map((u) => [u.task.id, u.group.locations])).toEqual([
      ["t1", [{ file: "s2.jsonl", line: 7 }]],
    ]);
  });

  it("skips stored locations and lines not newer than lastSeen", () => {
    const r = dedupRuleFindings(
      [
        finding("github-pat", "s1.jsonl", 3, "2026-02-20T00:00:00Z"),
        finding("github-pat", "s9.jsonl", 1, "2026-02-09T00:00:00Z"),
      ],
      [ruleTask(stored)],
      "agent-1",
    );
    expect(r.toFile).toEqual([]);
    expect(r.toUpdate).toEqual([]);
    expect(r.skipped).toEqual(["github-pat"]);
  });

  it("counts an unstored match with no timestamp as new", () => {
    const r = dedupRuleFindings(
      [finding("github-pat", "s2.jsonl", 7)],
      [ruleTask(stored)],
      "agent-1",
    );
    expect(r.toUpdate).toHaveLength(1);
  });

  it("falls back to firstSeen for a legacy task with no lastSeen", () => {
    const r = dedupRuleFindings(
      [finding("github-pat", "s2.jsonl", 7, "2026-02-01T00:00:00Z")],
      [ruleTask({ firstSeen: lastSeen, locations: [] })],
      "agent-1",
    );
    expect(r.skipped).toEqual(["github-pat"]);
  });

  it("updates only the newest of several open tasks", () => {
    const r = dedupRuleFindings(
      [finding("github-pat", "s2.jsonl", 7)],
      [
        ruleTask(stored, { id: "old", createdAt: "2026-01-01T00:00:00Z" }),
        ruleTask(stored, { id: "new", createdAt: "2026-02-05T00:00:00Z" }),
        ruleTask(stored, { id: "mid", createdAt: "2026-02-01T00:00:00Z" }),
      ],
      "agent-1",
    );
    expect(r.toUpdate.map((u) => u.task.id)).toEqual(["new"]);
  });

  it("files a new task once the previous one is closed", () => {
    for (const status of ["done", "closed", "cancelled"]) {
      const r = dedupRuleFindings(
        [finding("github-pat", "s2.jsonl", 7)],
        [ruleTask(stored, { status })],
        "agent-1",
      );
      expect(r.toFile.map((g) => g.rule)).toEqual(["github-pat"]);
      expect(r.toUpdate).toEqual([]);
    }
  });

  it("ignores other agents' and other rules' tasks", () => {
    const r = dedupRuleFindings(
      [finding("github-pat", "s1.jsonl", 3)],
      [
        ruleTask({ ...stored, agentId: "agent-2" }),
        ruleTask({ ...stored, rule: "aws-access-token" }),
      ],
      "agent-1",
    );
    expect(r.toFile.map((g) => g.rule)).toEqual(["github-pat"]);
  });
});

describe("buildRuleTaskUpdate", () => {
  const groupOf = (findings: GitleaksFinding[]) => {
    const [g] = groupByRule(findings);
    if (!g) throw new Error("no group");
    return g;
  };

  it("adds to the totals and puts new examples first", () => {
    const patch = buildRuleTaskUpdate(
      ruleTask({
        firstSeen: "2026-02-01T00:00:00Z",
        lastSeen: "2026-02-10T00:00:00Z",
        locationCount: 50,
        sessionCount: 30,
        locations: [{ file: "s1.jsonl", line: 3 }],
        sessions: ["s1"],
      }),
      groupOf([
        finding("github-pat", "s1.jsonl", 9, "2026-02-20T00:00:00Z"),
        finding("github-pat", "s2.jsonl", 7, "2026-02-21T00:00:00Z"),
      ]),
      OPTS,
    );
    expect(metaOf(patch)).toEqual({
      agentId: "agent-1",
      rule: "github-pat",
      firstSeen: "2026-02-01T00:00:00Z",
      lastSeen: OPTS.now,
      sessionCount: 31,
      sessions: ["s2", "s1"],
      locationCount: 52,
      locations: [
        { file: "s2.jsonl", line: 7 },
        { file: "s1.jsonl", line: 9 },
        { file: "s1.jsonl", line: 3 },
      ],
    });
    expect(patch.description as string).toContain("52");
    expect(patch.description as string).toContain("- s2.jsonl:7");
  });

  it("derives totals for a legacy task and bounds its huge location list", () => {
    const locations = Array.from({ length: 100_000 }, (_, i) => ({
      file: "old.jsonl",
      line: i + 1,
    }));
    const patch = buildRuleTaskUpdate(
      ruleTask({
        firstSeen: "2026-02-01T00:00:00Z",
        locations,
        sessions: ["old"],
      }),
      groupOf([finding("github-pat", "s2.jsonl", 7)]),
      OPTS,
    );
    expect(metaOf(patch).locationCount).toBe(100_001);
    expect(metaOf(patch).sessionCount).toBe(2);
    expect(metaOf(patch).locations).toHaveLength(20);
    expect(JSON.stringify(patch).length).toBeLessThan(5_000);
  });

  it("bounds a huge stored session list and keeps the new session first", () => {
    const sessions = Array.from({ length: 100_000 }, (_, i) => `old-${i}`);
    const patch = buildRuleTaskUpdate(
      ruleTask({ firstSeen: "2026-02-01T00:00:00Z", locations: [], sessions }),
      groupOf([finding("github-pat", "new.jsonl", 7)]),
      OPTS,
    );
    expect(metaOf(patch).sessionCount).toBe(100_001);
    expect(metaOf(patch).sessions).toHaveLength(20);
    expect(metaOf(patch).sessions[0]).toBe("new");
    expect(JSON.stringify(patch).length).toBeLessThan(5_000);
  });
});

describe("buildRuleTaskPayload", () => {
  it("stays bounded with 100,000 matches and keeps the newest", () => {
    const findings = Array.from({ length: 100_000 }, (_, i) =>
      finding(
        "github-pat",
        `s${i}.jsonl`,
        1,
        new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
      ),
    );
    // A repeated file:line counts once.
    findings.push(findings[0] as GitleaksFinding);
    const [group] = dedupRuleFindings(findings, [], "agent-1").toFile;
    const payload = buildRuleTaskPayload(group as never, OPTS);
    const meta = metaOf(payload);
    expect(meta.locationCount).toBe(100_000);
    expect(meta.sessionCount).toBe(100_000);
    expect(meta.locations).toHaveLength(20);
    expect(meta.sessions).toHaveLength(20);
    expect(meta.locations?.[0]).toEqual({ file: "s99999.jsonl", line: 1 });
    expect(meta.sessions[0]).toBe("s99999");
    expect(meta.firstSeen).toBe(OPTS.now);
    expect(meta.lastSeen).toBe(OPTS.now);
    expect(payload.description as string).toContain("100000");
    expect(payload.description as string).toContain("- s99999.jsonl:1");
    expect(JSON.stringify(payload).length).toBeLessThan(5_000);
  });
});
