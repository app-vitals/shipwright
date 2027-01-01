import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { maskValue } from "./classify.ts";
import { githubToken } from "./github-token.fixture.ts";
import {
  type GitleaksFinding,
  type GitleaksGroup,
  groupByRule,
} from "./gitleaks.ts";
import {
  assignOneRule,
  buildRuleTaskPayload,
  buildRuleTaskUpdate,
  buildSecretMap,
  buildTaskPayload,
  dedup,
  dedupRuleFindings,
  dropFalseMatches,
  dropIgnoredRules,
  dropJudged,
  fetchLeakTasks,
  formatSummary,
  groupFindings,
  isActiveRuleTask,
  isCredentialName,
  knownCredentialNames,
  type LeakGroup,
  type LeakMetadata,
  leakMemory,
  MAX_FINGERPRINTS,
  pickSince,
  secretNames,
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

describe("secretNames", () => {
  it("merges exposed names into the flagged ones without repeats", () => {
    expect(
      secretNames({
        secretKeys: ["KEY_A", "BOTH"],
        exposedSecretKeys: ["GADGET", "BOTH"],
      }),
    ).toEqual({
      flagged: ["KEY_A", "BOTH", "GADGET"],
      exposed: new Set(["GADGET", "BOTH"]),
    });
  });

  it("treats an absent or malformed field as empty and keeps strings only", () => {
    for (const exposedSecretKeys of [undefined, null, "GADGET", { a: 1 }])
      expect(secretNames({ secretKeys: ["KEY_A"], exposedSecretKeys })).toEqual(
        { flagged: ["KEY_A"], exposed: new Set() },
      );
    expect(
      secretNames({ exposedSecretKeys: [1, null, "GADGET"] }).flagged,
    ).toEqual(["GADGET"]);
  });

  it("leaves the value filters in place for exposed names", () => {
    const env = { GADGET: A, TINY: "abc", BROKERED: "broker-managed:some-org" };
    const { flagged } = secretNames({ exposedSecretKeys: Object.keys(env) });
    expect(buildSecretMap(env, flagged)).toEqual({ GADGET: A });
  });
});

describe("isCredentialName", () => {
  it("matches whole name segments, in any case", () => {
    for (const name of [
      "SERVICE_TOKEN",
      "api_key",
      "TOKEN",
      "CLIENT_SECRET_V2",
      "DB_PASSWORD",
      "PGPASSWORD",
    ])
      expect([name, isCredentialName(name)]).toEqual([name, true]);
  });

  it("does not match plurals or substrings", () => {
    for (const name of [
      "MAX_OUTPUT_TOKENS",
      "MONKEY",
      "TOKENIZER",
      "KEYBOARD_LAYOUT",
      "PATH",
    ])
      expect([name, isCredentialName(name)]).toEqual([name, false]);
  });
});

describe("buildSecretMap unflagged names", () => {
  it("adds credential-named and model sign-in variables", () => {
    const env = {
      SERVICE_TOKEN: A,
      PGPASSWORD: A,
      CLAUDE_CODE_OAUTH_TOKEN: A,
      ANTHROPIC_API_KEY: A,
      ANTHROPIC_AUTH_TOKEN: A,
      CODEX_API_KEY: A,
      PLAIN: A,
    };
    expect(Object.keys(buildSecretMap(env, [])).sort()).toEqual([
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CODEX_API_KEY",
      "PGPASSWORD",
      "SERVICE_TOKEN",
    ]);
  });

  it("skips identifier and location names", () => {
    const env = Object.fromEntries(
      [
        "ID",
        "IDS",
        "URL",
        "URI",
        "PATH",
        "FILE",
        "DIR",
        "NAME",
        "HOST",
        "ENDPOINT",
      ].map((suffix) => [`SERVICE_KEY_${suffix}`, A]),
    );
    expect(buildSecretMap(env, [])).toEqual({});
  });

  it("skips URLs, filesystem paths, placeholders and short values", () => {
    const env = {
      A_TOKEN: "https://svc.test/synthetic",
      B_TOKEN: "postgres://user:synthetic@db.test/name",
      C_KEY: "/var/run/synthetic/credential",
      D_KEY: "/home/synthetic/.config/key.pem",
      E_SECRET: "broker-managed",
      F_SECRET: "broker-managed:some-org",
      G_PASSWORD: "ab12",
      H_PASSWORD: "aaaaaaaaaaaa",
    };
    expect(buildSecretMap(env, [])).toEqual({});
  });

  it("keeps an encoded value that only starts with a slash", () => {
    const env = {
      A_KEY: "/q7Rz+synthetic/Ab12==",
      B_KEY: "/q7Rzsynthetic/Ab12Cd34",
      C_KEY: "/singlesegment-synthetic",
    };
    expect(buildSecretMap(env, [])).toEqual(env);
  });

  it("leaves flagged keys unfiltered by name or value shape", () => {
    const env = {
      SERVICE_KEY_ID: A,
      HOOK: "https://svc.test/synthetic",
      KEY_FILE: "/var/run/synthetic/credential",
    };
    expect(buildSecretMap(env, Object.keys(env))).toEqual(env);
  });

  it("drops an unflagged sign-in name that holds a URL", () => {
    const env = { ANTHROPIC_AUTH_TOKEN: "https://svc.test/synthetic" };
    expect(buildSecretMap(env, [])).toEqual({});
  });
});

describe("groupFindings", () => {
  it("groups per var with earliest timestamp and unique sessions, newest first", () => {
    const f = (
      envVar: string,
      sessionId: string,
      timestamp: string | null,
    ) => ({
      envVar,
      sessionId,
      file: "x",
      line: 1,
      timestamp,
      source: "message" as const,
    });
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
      {
        envVar: "A",
        firstSeen: "2026-03-01T00:00:00Z",
        sessions: ["s3"],
        places: 1,
        locations: [{ file: "x", line: 1 }],
        sources: ["message"],
      },
      {
        envVar: "B",
        firstSeen: "2026-02-01T00:00:00Z",
        sessions: ["s2", "s1"],
        places: 1,
        locations: [{ file: "x", line: 1 }],
        sources: ["message"],
      },
    ]);
  });
});

describe("dedup", () => {
  const groups: LeakGroup[] = [
    {
      envVar: "KEY_A",
      firstSeen: "t",
      sessions: ["s"],
      places: 1,
      locations: [],
      sources: [],
    },
    {
      envVar: "KEY_B",
      firstSeen: "t",
      sessions: ["s"],
      places: 1,
      locations: [],
      sources: [],
    },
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

  it("files again after a closed task: the value is still in settings", () => {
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
      places: 3,
      locations: [],
      sources: ["command output"],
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
        lastSeen: "2026-03-01T10:20:30.000Z",
        sessionCount: 2,
        sessions: ["s1", "s2"],
        locationCount: 3,
        locations: [],
        sources: ["command output"],
        fingerprints: [],
      },
    });
  });

  it("stores the totals and only the 20 most recent sessions and locations", () => {
    const [group] = groupFindings(
      Array.from({ length: 100_000 }, (_, i) => ({
        envVar: "KEY_A",
        sessionId: `sess-${i}`,
        file: `f${i}.jsonl`,
        line: 1,
        timestamp: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
        source: "message" as const,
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
    expect(meta.locationCount).toBe(100_000);
    expect(meta.locations).toEqual(
      Array.from({ length: 20 }, (_, i) => ({
        file: `f${99_999 - i}.jsonl`,
        line: 1,
      })),
    );
    expect(big.description as string).toContain("100000");
    expect(JSON.stringify(big).length).toBeLessThan(5_000);
  });

  it("names the agent, kind, source, last 4 and place count", () => {
    const named = buildTaskPayload(
      {
        envVar: "KEY_A",
        firstSeen: "t",
        sessions: ["s1"],
        places: 3,
        locations: [],
        sources: ["command output", "file read"],
      },
      { ...OPTS, agentName: "Helper Bot", last4: "3210" },
    );
    expect(named.title).toBe("Rotate leaked key: KEY_A (Helper Bot, agent-1)");
    const d = named.description as string;
    expect(d).toContain("Helper Bot (`agent-1`)");
    expect(d).toContain("Kind: env var `KEY_A`");
    expect(d).toContain("Source: command output, file read");
    expect(d).toContain("ends in `3210`");
    expect(d).toContain("Places (file:line): 3");
  });

  it("falls back to the id and shows no characters of a short value", () => {
    expect(p.title).toBe("Rotate leaked key: KEY_A (Agent-1)");
    expect(p.description as string).toContain(
      "no characters can be shown safely",
    );
  });

  it("has a Human steps section pointing at the rotate command", () => {
    const d = p.description as string;
    expect(d).toContain("## Human steps");
    expect(d).toContain(`rotate-leaked-key ${p.id}`);
  });

  it("points a managed name at where it is set, not at the rotate command", () => {
    const task = buildTaskPayload(
      {
        envVar: "GH_TOKEN",
        firstSeen: "t",
        sessions: ["s1"],
        places: 1,
        locations: [],
        sources: [],
      },
      OPTS,
    );
    const d = task.description as string;
    expect(d).toContain("Replace on the Connections tab (GitHub card)");
    expect(d).toContain("`rotate-leaked-key` does not apply");
    expect(d).not.toContain(`rotate-leaked-key ${task.id}`);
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
  const task = (
    rule: string | undefined,
    status: string,
    agentId = "agent-1",
  ) => ({
    status,
    metadata: { leakPatrol: { agentId, rule } },
  });
  it("is true for a pending/in_progress/blocked task of the same rule and agent", () => {
    for (const status of ["pending", "in_progress", "blocked"])
      expect(
        isActiveRuleTask(task("github-pat", status), "agent-1", "github-pat"),
      ).toBe(true);
  });
  it("is false once the task is done, closed or cancelled", () => {
    for (const status of ["done", "closed", "cancelled"])
      expect(
        isActiveRuleTask(task("github-pat", status), "agent-1", "github-pat"),
      ).toBe(false);
  });
  it("is false for another agent, another rule or an env-var task", () => {
    expect(
      isActiveRuleTask(
        task("github-pat", "pending", "agent-2"),
        "agent-1",
        "github-pat",
      ),
    ).toBe(false);
    expect(
      isActiveRuleTask(
        task("aws-access-token", "pending"),
        "agent-1",
        "github-pat",
      ),
    ).toBe(false);
    expect(
      isActiveRuleTask(task(undefined, "pending"), "agent-1", "github-pat"),
    ).toBe(false);
    expect(
      isActiveRuleTask({ status: "pending" }, "agent-1", "github-pat"),
    ).toBe(false);
  });
});

const OPTS = {
  agentId: "agent-1",
  cronId: "leak-patrol",
  now: "2026-03-01T00:00:00.000Z",
};
const tokenFor = (seed: string) =>
  ["gh", "p_", "Q7w2E9r4T1y6U3i8O5p0A2s4", seed].join("");
const finding = (
  rule: string,
  file: string,
  line: number,
  timestamp: string | null = null,
  value = tokenFor("Lm2Pz"),
): GitleaksFinding => ({
  value,
  source: "message",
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
/** `count` distinct keys ending in their number, each a minute newer. */
const manyKeys = (count: number, from: number) =>
  Array.from({ length: count }, (_, i) =>
    finding(
      "github-pat",
      `s${from + i}.jsonl`,
      1,
      new Date(Date.UTC(2026, 1, 20, 0, from + i)).toISOString(),
      tokenFor(`K${100 + from + i}`),
    ),
  );
/** last4 of the 20 newest of `total` keys from manyKeys, newest first. */
const newestKeys = (total: number) =>
  Array.from({ length: 20 }, (_, i) => `K${100 + total - 1 - i}`);
const printOf = (value: string) => maskValue(value).fingerprint as string;
const metaOf = (p: Record<string, unknown>) =>
  (p.metadata as { leakPatrol: LeakMetadata }).leakPatrol;

/** A token with a wrong checksum. */
const damaged = (() => {
  const v = githubToken("Lp8Xd3Kf6Ny1Tq9Wm4Bz7Rc2Vh5Sg0");
  return v.slice(0, -1) + (v.endsWith("a") ? "b" : "a");
})();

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

describe("dropFalseMatches", () => {
  it("drops example, placeholder and masked values and counts them by reason", () => {
    const at = (line: number, value: string) =>
      finding("github-pat", "s1.jsonl", line, null, value);
    const r = dropFalseMatches([
      at(1, ["AKIA", "IOSFODNN7", "EXAMPLE"].join("")),
      at(2, "<your-token>"),
      at(3, ["gh", "p_", "****************"].join("")),
      at(4, tokenFor("Lm2Pz")),
    ]);
    expect(r.dropped).toEqual({ example: 1, placeholder: 1, masked: 1 });
    expect(r.kept.map((f) => f.line)).toEqual([4]);
  });

  it("drops values whose format proves them fake", () => {
    const at = (line: number, value: string, rule = "github-pat") =>
      finding(rule, "s1.jsonl", line, null, value);
    const r = dropFalseMatches(
      [
        at(1, githubToken("Zk4Qm9Tn2Vx7Rb5Wc8Ld3Pf6Hs1Jg0")),
        at(2, damaged),
        at(3, "9f3c1a7e5b2d8c4f6a0e".repeat(2), "sourcegraph-access-token"),
      ],
      { isGitObject: () => true },
    );
    expect(r.dropped).toEqual({ bad_checksum: 1, git_object: 1 });
    expect(r.kept.map((f) => f.line)).toEqual([1]);
  });

  describe("with the agent's own values", () => {
    const own = githubToken("Zk4Qm9Tn2Vx7Rb5Wc8Ld3Pf6Hs1Jg0");
    const armor = (w: string) => ["-----", w, " PRIVATE KEY-----"].join("");
    const body = "Q7w2E9r4T1y6U3i8O5p0A2s4D6f8G1h3J5k7L9z0X2c4V6b8N1m3";
    const ownKey = `${armor("BEGIN")}\n${body.slice(0, 26)}\n${body.slice(26)}\n${armor("END")}`;
    const drop = (value: string, secrets: string[]) =>
      dropFalseMatches([finding("github-pat", "s1.jsonl", 1, null, value)], {
        secrets,
      });

    it("keeps a damaged value that holds a piece of one", () => {
      const broken = own.slice(0, -1) + (own.endsWith("a") ? "b" : "a");
      expect(drop(broken, []).dropped).toEqual({ bad_checksum: 1 });
      expect(drop(broken, [own]).kept).toHaveLength(1);
      // A key cut short, as JSON escapes it in a transcript.
      const cut = `${armor("BEGIN")}\\n${body.slice(0, 26)}\\n${body.slice(26, 40)}\\n${armor("END")}`;
      expect(drop(cut, []).dropped).toEqual({ bad_private_key: 1 });
      expect(drop(cut, [ownKey]).kept).toHaveLength(1);
    });

    it("keeps such a value whatever else would drop it", () => {
      expect(drop(`${own}EXAMPLE`, [own]).kept).toHaveLength(1);
    });

    it("drops a damaged value of another key", () => {
      expect(drop(damaged, [own, ownKey]).dropped).toEqual({ bad_checksum: 1 });
    });
  });
});

describe("assignOneRule", () => {
  it("gives a value matched by two rules one rule, so it is listed once", () => {
    const out = assignOneRule([
      finding("z-rule", "s1.jsonl", 1),
      finding("a-rule", "s1.jsonl", 1),
      finding("z-rule", "s2.jsonl", 2),
      finding("z-rule", "s3.jsonl", 3, null, tokenFor("other")),
    ]);
    expect(out.map((f) => f.rule)).toEqual([
      "a-rule",
      "a-rule",
      "a-rule",
      "z-rule",
    ]);
    const [a] = groupByRule(out);
    expect(a?.keys.map((k) => k.count)).toEqual([2]);
  });
});

describe("formatSummary", () => {
  it("counts drops by reason, also on a no_op", () => {
    const line = formatSummary({
      outcome: "no_op",
      metrics: {
        leaked: 0,
        rules: 0,
        ignored: 0,
        dropped: 3,
        dropped_placeholder: 1,
        dropped_example: 1,
        dropped_masked: 1,
      },
      filed: [],
      updated: [],
      skipped: [],
    });
    expect(line).toContain("3 dropped (example 1, masked 1, placeholder 1)");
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

  it("files a new task for a closed key only while it is still in settings", () => {
    for (const status of ["done", "closed", "cancelled"]) {
      const tasks = [
        ruleTask(
          { ...stored, fingerprints: [printOf(tokenFor("Lm2Pz"))] },
          { status },
        ),
      ];
      const memory = leakMemory(tasks, "agent-1");
      const { kept } = dropJudged(
        [finding("github-pat", "s2.jsonl", 7)],
        memory,
        [tokenFor("Lm2Pz")],
      );
      const r = dedupRuleFindings(kept, tasks, "agent-1");
      expect(r.toFile.map((g) => g.rule)).toEqual(["github-pat"]);
      expect(r.toUpdate).toEqual([]);
      const filed = buildRuleTaskPayload(r.toFile[0] as GitleaksGroup, {
        agentId: "agent-1",
        cronId: "leak-patrol",
        now: "2026-03-01T00:00:00.000Z",
        memory,
      });
      expect(filed.description).toContain("not replaced");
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
      keyCount: 1,
      keys: [
        {
          kind: "GitHub personal access token",
          source: "message",
          last4: "Lm2Pz".slice(-4),
          fingerprint: expect.any(String),
          count: 2,
          example: "s2.jsonl:7",
        },
      ],
      locationCount: 52,
      locations: [
        { file: "s2.jsonl", line: 7 },
        { file: "s1.jsonl", line: 9 },
        { file: "s1.jsonl", line: 3 },
      ],
      fingerprints: [printOf(tokenFor("Lm2Pz"))],
      // The task listed none, so its earlier keys are unknown.
      partialFingerprints: true,
    });
    expect(patch.description as string).toContain("52");
    expect(patch.description as string).toContain(
      "- GitHub personal access token, from message, ends in `m2Pz`, 2 places, e.g. s2.jsonl:7",
    );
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

  it("merges stored keys by fingerprint and lists new ones first", () => {
    const [old] = groupOf([finding("github-pat", "s1.jsonl", 3)]).keys;
    const oldKey = { ...old, count: 5 } as NonNullable<typeof old>;
    const fresh = buildRuleTaskUpdate(
      ruleTask({ keys: [oldKey], keyCount: 1 }),
      groupOf([
        finding("github-pat", "s2.jsonl", 7, "2026-02-21T00:00:00Z"),
        finding(
          "github-pat",
          "s3.jsonl",
          1,
          "2026-02-22T00:00:00Z",
          tokenFor("Zk4Qm"),
        ),
      ]),
      { ...OPTS, agentName: "Helper Bot" },
    );
    expect(metaOf(fresh).keyCount).toBe(2);
    expect(metaOf(fresh).keys?.map((k) => [k.last4, k.count])).toEqual([
      ["k4Qm", 1],
      ["m2Pz", 6],
    ]);
    expect(fresh.description as string).toContain("Helper Bot (`agent-1`)");
  });

  it("keeps the 20 newest of 20 stored and 5 new keys and counts all 25", () => {
    const { keys } = groupOf(manyKeys(20, 0));
    const patch = buildRuleTaskUpdate(
      ruleTask({ keys, keyCount: 20 }),
      groupOf(manyKeys(5, 20)),
      OPTS,
    );
    expect(metaOf(patch).keyCount).toBe(25);
    expect(metaOf(patch).keys?.map((k) => k.last4)).toEqual(newestKeys(25));
    expect(metaOf(patch).fingerprints).toHaveLength(25);
    expect(patch.description as string).toContain(
      "Keys (25, 20 newest shown):",
    );
  });

  it("keeps the not-replaced note once the open task holds the key", () => {
    const patch = buildRuleTaskUpdate(
      ruleTask({
        fingerprints: [printOf(tokenFor("Lm2Pz"))],
        notReplaced: ["old-task"],
      }),
      groupOf([finding("github-pat", "s2.jsonl", 7)]),
      { ...OPTS, memory: { closed: new Map() } },
    );
    expect(metaOf(patch).notReplaced).toEqual(["old-task"]);
    expect(patch.description as string).toContain("not replaced");
    expect(patch.description as string).toContain("`old-task`");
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
  it("lists the 20 newest of 25 keys but counts and remembers all 25", () => {
    const [group] = groupByRule(manyKeys(25, 0));
    const payload = buildRuleTaskPayload(group as never, OPTS);
    expect(metaOf(payload).fingerprints).toEqual(
      manyKeys(25, 0)
        .reverse()
        .map((f) => printOf(f.value as string)),
    );
    expect(metaOf(payload).keyCount).toBe(25);
    expect(metaOf(payload).keys?.map((k) => k.last4)).toEqual(newestKeys(25));
    expect(payload.description as string).toContain(
      "Keys (25, 20 newest shown):",
    );
  });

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
    expect(payload.description as string).toContain("e.g. s99999.jsonl:1");
    expect(meta.keys).toHaveLength(1);
    expect(meta.keys?.[0]?.count).toBe(100_000);
    expect(JSON.stringify(payload).length).toBeLessThan(5_000);
  });
});

describe("fingerprints", () => {
  const value = tokenFor("Lm2Pz");

  it("is one way, stable across escapes and unset for a short value", () => {
    expect(printOf(value)).toMatch(/^[0-9a-f]{64}$/);
    expect(printOf(`${value}\\n`)).toBe(printOf(value));
    expect(printOf(tokenFor("other"))).not.toBe(printOf(value));
    expect(maskValue("Q7w2E9r4T1").fingerprint).toBeUndefined();
  });

  it("is stored on a new rule task and never holds the value", () => {
    const [group] = groupByRule([finding("github-pat", "s1.jsonl", 1)]);
    const p = buildRuleTaskPayload(group as never, OPTS);
    expect(metaOf(p).fingerprints).toEqual([printOf(value)]);
    expect(JSON.stringify(p)).not.toContain(value);
  });

  it("keeps the newest up to the limit and stays under 50,000 characters", () => {
    const old = Array.from({ length: MAX_FINGERPRINTS }, (_, i) =>
      printOf(tokenFor(`old${i}`)),
    );
    const path = `/home/agent/.claude/projects/${"p".repeat(120)}`;
    const [group] = groupByRule(
      Array.from({ length: 30 }, (_, i) =>
        finding(
          "github-pat",
          `${path}/s${i}.jsonl`,
          1,
          null,
          tokenFor(`n${i}`),
        ),
      ),
    );
    const patch = buildRuleTaskUpdate(
      ruleTask({ fingerprints: old }),
      group as never,
      OPTS,
    );
    const prints = metaOf(patch).fingerprints as string[];
    expect(prints).toHaveLength(MAX_FINGERPRINTS);
    expect(prints).toContain(printOf(tokenFor("n29")));
    expect(prints).toContain(old[0] as string);
    expect(prints).not.toContain(old.at(-1) as string);
    expect(JSON.stringify(metaOf(patch)).length).toBeLessThan(50_000);
  });
});

describe("dropJudged", () => {
  const value = tokenFor("Lm2Pz");
  const held = { fingerprints: [printOf(value)] };
  const two = [
    finding("github-pat", "s1.jsonl", 1),
    finding("github-pat", "s2.jsonl", 2),
  ];
  const judge = (tasks: unknown[], settings: string[] = [], findings = two) =>
    dropJudged(findings, leakMemory(tasks as never, "agent-1"), settings);

  it("drops a value whose task was cancelled or done, counting it once", () => {
    for (const status of ["cancelled", "done", "released"]) {
      const r = judge([ruleTask(held, { status })]);
      expect(r.kept).toEqual([]);
      expect(r.judged).toBe(1);
    }
  });

  it("remembers an env-var task and a task filed with keys only", () => {
    const env = { rule: undefined, envVar: "KEY_A" };
    const keys = [
      {
        kind: "k",
        source: "s",
        count: 1,
        example: "e",
        fingerprint: printOf(value),
      },
    ];
    for (const meta of [{ ...held, ...env }, { keys }])
      expect(judge([ruleTask(meta, { status: "done" })]).judged).toBe(1);
  });

  it("keeps a different value of the same kind", () => {
    const other = finding("github-pat", "s3.jsonl", 1, null, tokenFor("new"));
    const r = judge([ruleTask(held, { status: "done" })], [], [other]);
    expect(r.kept).toEqual([other]);
    expect(r.judged).toBe(0);
  });

  it("keeps a closed value that is still in settings, escaped or not", () => {
    const r = judge([ruleTask(held, { status: "done" })], [`${value}\n`]);
    expect(r.kept).toHaveLength(2);
  });

  it("keeps a value an open task holds, another agent's, or one unknown", () => {
    const closed = ruleTask(held, { status: "done" });
    for (const tasks of [
      [closed, ruleTask(held, { id: "t2" })],
      [ruleTask({ ...held, agentId: "agent-2" }, { status: "done" })],
      [ruleTask({}, { status: "done" })],
    ])
      expect(judge(tasks).kept).toHaveLength(2);
    const short = finding("r", "s1.jsonl", 1, null, "Q7w2E9r4T1");
    expect(judge([closed], [], [short]).kept).toEqual([short]);
  });
});

describe("dedupRuleFindings with fingerprints", () => {
  const stored = {
    lastSeen: "2026-02-10T00:00:00Z",
    locations: [{ file: "s1.jsonl", line: 3 }],
    fingerprints: [printOf(tokenFor("Lm2Pz"))],
  };
  const fresh = finding("github-pat", "s1.jsonl", 3, null, tokenFor("new"));

  it("counts an unheld key at a known place as a new key, not a new place", () => {
    const r = dedupRuleFindings([fresh], [ruleTask(stored)], "agent-1");
    expect(r.toUpdate[0]?.group.keys).toHaveLength(1);
    expect(r.toUpdate[0]?.group.locations).toEqual([]);
    expect(r.toUpdate[0]?.group.sessions).toEqual([]);
  });

  it("does not when the task's list is missing, partial or full", () => {
    const full = Array.from({ length: MAX_FINGERPRINTS }, (_, i) =>
      `${i}`.padStart(64, "0"),
    );
    for (const meta of [
      { fingerprints: undefined },
      { partialFingerprints: true },
      { fingerprints: full },
    ]) {
      const r = dedupRuleFindings(
        [fresh],
        [ruleTask({ ...stored, ...meta })],
        "agent-1",
      );
      expect(r.skipped).toEqual(["github-pat"]);
    }
  });
});

describe("fetchLeakTasks", () => {
  const read = (...pages: Response[]) =>
    fetchLeakTasks(
      (async () => pages.shift() as Response) as unknown as typeof fetch,
      "https://store.example",
      "token",
      "agent-1",
    );
  const page = (body: unknown) => Response.json(body);

  it("returns every page", async () => {
    const tasks = await read(
      page({ tasks: [{ id: "a" }], total: 2, nextCursor: "c1" }),
      page({ tasks: [{ id: "b" }], total: 2, nextCursor: null }),
    );
    expect(tasks.map((t) => t.id)).toEqual(["a", "b"]);
  });

  it("throws on a failed read, also after a good page", async () => {
    await expect(
      read(
        page({ tasks: [], nextCursor: "c1" }),
        new Response("", { status: 500 }),
      ),
    ).rejects.toThrow("500");
  });

  it("throws on a partial read", async () => {
    await expect(read(page({}))).rejects.toThrow("no task list");
    await expect(
      read(page({ tasks: [], total: 1, nextCursor: null })),
    ).rejects.toThrow("0 of 1");
    await expect(
      read(
        page({ tasks: [], nextCursor: "c1" }),
        page({ tasks: [], nextCursor: "c1" }),
      ),
    ).rejects.toThrow("repeated cursor");
  });

  it("throws on a cursor it cannot follow, also after a good page", async () => {
    for (const nextCursor of [5, ""]) {
      const bad = () => page({ tasks: [], nextCursor });
      await expect(read(bad())).rejects.toThrow("unreadable cursor");
      await expect(
        read(page({ tasks: [], nextCursor: "c1" }), bad()),
      ).rejects.toThrow("unreadable cursor");
    }
  });

  it("throws on a degraded scope, also after a good page", async () => {
    const degraded = () =>
      page({ tasks: [], total: 0, nextCursor: null, scopeDegraded: true });
    await expect(read(degraded())).rejects.toThrow("degraded agent scope");
    await expect(
      read(page({ tasks: [], total: 0, nextCursor: "c1" }), degraded()),
    ).rejects.toThrow("degraded agent scope");
  });
});

describe("the not-replaced mark", () => {
  const { fingerprint } = maskValue(A);
  const memory = { closed: new Map([[fingerprint as string, "old-task"]]) };
  const opts = {
    agentId: "agent-1",
    cronId: "leak-patrol",
    now: "2026-01-02T00:00:00.000Z",
    memory,
  };
  const [group] = groupFindings(
    [
      {
        envVar: "KEY_A",
        file: "s.jsonl",
        line: 1,
        sessionId: "s",
        source: "message",
        timestamp: opts.now,
      } as Parameters<typeof groupFindings>[0][number],
    ],
    opts.now,
  );
  const build = (print: string | undefined) =>
    buildTaskPayload(group as LeakGroup, { ...opts, fingerprint: print });

  it("names the closed task that held the value", () => {
    const task = build(fingerprint);
    expect(task.description).toContain("not replaced");
    expect(task.description).toContain("`old-task`");
  });

  it("is absent for a value no closed task held", () => {
    expect(build("0".repeat(64)).description).not.toContain("not replaced");
  });
});

describe("knownCredentialNames", () => {
  it("lists flagged and credential-named variables, whatever they hold", () => {
    expect(
      knownCredentialNames(
        {
          GONE_TOKEN: "broker-managed",
          LIVE_API_KEY: "x",
          SERVICE_KEY_ID: "x",
          PLAIN: "x",
        },
        ["GADGET", "HOOK_URL"],
        ["CONFIGURED_SECRET", "OTHER"],
      ),
    ).toEqual(["CONFIGURED_SECRET", "GADGET", "GONE_TOKEN", "LIVE_API_KEY"]);
  });
});

describe("cut-off and name-matched env-var tasks", () => {
  const group: LeakGroup = {
    envVar: "KEY_A",
    firstSeen: "t",
    sessions: ["s1"],
    places: 1,
    locations: [],
    sources: ["command output"],
  };
  const print = "a".repeat(64);
  const piecePrint = "b".repeat(64);

  it("says how much is missing and remembers both fingerprints", () => {
    const p = buildTaskPayload(group, {
      ...OPTS,
      fingerprint: print,
      pieceFingerprints: [piecePrint],
      last4: "9f3c",
      missing: 20,
    });
    expect(p.description).toContain("20 characters short");
    expect(p.description).toContain("ends in `9f3c`");
    expect(metaOf(p).missing).toBe(20);
    expect(metaOf(p).fingerprints).toEqual([print, piecePrint]);
  });

  it("says a name match is not the complete current value", () => {
    const p = buildTaskPayload(group, {
      ...OPTS,
      pieceFingerprints: [piecePrint],
      last4: "9f3c",
      byName: true,
    });
    expect(p.description).toContain("A value assigned to `KEY_A`");
    expect(p.description).toContain("ends in `9f3c`");
    expect(metaOf(p).byName).toBe(true);
    expect(metaOf(p).fingerprints).toEqual([piecePrint]);
  });

  it("adds no new field to a complete match", () => {
    const meta = metaOf(
      buildTaskPayload(group, { ...OPTS, fingerprint: print }),
    );
    expect("missing" in meta || "byName" in meta).toBe(false);
  });
});
