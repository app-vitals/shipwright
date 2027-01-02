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
  buildEnvTaskUpdate,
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
  selectTranscripts,
} from "./patrol.ts";
import {
  factsFrom,
  hostGuard,
  type KeyFacts,
  keyInUse,
  mergeFacts,
  parseFacts,
  type Seen,
  shapeOf,
  sight,
  verdictOf,
} from "./facts.ts";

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
  it("drops generic matches of either tool, counts them and keeps specific rules", () => {
    const r = dropIgnoredRules([
      finding("generic-api-key", "s1.jsonl", 1),
      finding("github-pat", "s1.jsonl", 2),
      finding("generic-password", "s2.jsonl", 3),
      finding("generic-credential-uri", "s2.jsonl", 4),
    ]);
    expect(r.ignored).toBe(3);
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

// ─── Evidence facts ──────────────────────────────────────────────────────────

const VALUE = "Zq7Rv2Kd9Wm4Xt6Bn1Yp8Lc3Hs5Jf0";
const bash = (command: string, text = command) =>
  sight({
    obj: {
      message: {
        content: [
          { type: "tool_use", id: "t1", name: "Bash", input: { command } },
        ],
      },
    },
    texts: [text],
    needles: [VALUE],
    commands: new Map(),
    toolNames: new Map(),
    names: new Set(["SERVICE_TOKEN"]),
  }) ?? {};
const output = (name: string, text: string, command?: string) =>
  sight({
    obj: {
      message: {
        content: [{ type: "tool_result", tool_use_id: "t1", content: text }],
      },
    },
    texts: [text],
    needles: [VALUE],
    commands: new Map(command === undefined ? [] : [["t1", command]]),
    toolNames: new Map([["t1", name]]),
    names: new Set(["SERVICE_TOKEN"]),
  }) ?? {};

describe("the program fact", () => {
  it("names a program from the fixed list", () => {
    for (const [command, program] of [
      [`curl -H "x: ${VALUE}" https://a.test`, "curl"],
      [`/usr/bin/git push https://u:${VALUE}@a.test/r`, "git"],
      [`gh auth login --with-token <<< ${VALUE}`, "gh"],
      [`cd /tmp && wget --header="x: ${VALUE}" a.test`, "wget"],
      [`curl -s \\\n  -H "x: ${VALUE}" https://a.test`, "curl"],
      [`A=1 timeout 5 curl -d ${VALUE} a.test`, "curl"],
      [`export SERVICE_TOKEN=${VALUE}; git fetch`, "git"],
      [`mytool --key ${VALUE} && git status`, "other"],
      [`synthetic-program-name ${VALUE}`, "other"],
    ] as const)
      expect([command, bash(command).program]).toEqual([command, program]);
  });

  it("takes it from the command behind the output", () => {
    for (const [command, program] of [
      ["env | grep SERVICE", "env or printenv"],
      ["printenv SERVICE_TOKEN", "env or printenv"],
      ["env A=1 curl https://a.test", "curl"],
      ["cat /tmp/config", "file read"],
      ["grep -r token /tmp", "file read"],
      ["mytool --show", undefined],
      // Writing a file or trimming a pipe reads none.
      ["cat > /tmp/out <<EOF\nx\nEOF", undefined],
      ["mytool --show 2>/dev/null | head -n 5", undefined],
      ["cat .env > /tmp/out", "file read"],
    ] as const)
      expect([command, output("Bash", VALUE, command).program]).toEqual([
        command,
        program,
      ]);
    expect(output("Read", VALUE).program).toBe("file read");
    expect(output("Bash", VALUE).program).toBeUndefined();
  });
});

describe("the name fact", () => {
  it("is a known credential or header name next to the value", () => {
    for (const [text, name] of [
      [`Authorization: Bearer ${VALUE}`, "Authorization"],
      [`-H "x-api-key: ${VALUE}"`, "X-API-Key"],
      [`{"PRIVATE-TOKEN":"${VALUE}"}`, "PRIVATE-TOKEN"],
      [`SERVICE_TOKEN=${VALUE}`, "SERVICE_TOKEN"],
      [`export SERVICE_TOKEN="${VALUE}"`, "SERVICE_TOKEN"],
    ] as const)
      expect([text, output("Bash", text).names]).toEqual([text, [name]]);
  });

  it("is never an unknown name copied from the line", () => {
    for (const text of [
      `X-Synthetic-Header: ${VALUE}`,
      `OTHER_NAME=${VALUE}`,
      `the key is ${VALUE}`,
    ])
      expect(output("Bash", text).names).toBeUndefined();
  });
});

describe("the destination fact", () => {
  const guard = hostGuard([VALUE]);
  const where = (seen: Seen) =>
    factsFrom([seen], { inUse: "no" }, guard).destinations;

  it("drops user info, port, path and query", () => {
    expect(
      where(bash(`curl "https://user:${VALUE}@API.Example.com:8443/a/b?c=1"`)),
    ).toEqual(["api.example.com"]);
    expect(where(output("Bash", `git@code.example.com:o/r ${VALUE}`))).toEqual([
      "code.example.com",
    ]);
  });

  it("names this machine and the cluster only as a category", () => {
    for (const host of ["localhost:3000", "127.0.0.1", "[::1]:80", "0.0.0.0"])
      expect([host, where(bash(`curl http://${host}/x -d ${VALUE}`))]).toEqual([
        host,
        ["this machine"],
      ]);
    for (const host of [
      "task-store:3002",
      "store.ns.svc.cluster.local",
      "db.internal",
      "10.1.2.3",
      "192.168.0.4",
      "172.20.0.1",
    ])
      expect([host, where(bash(`curl http://${host}/x -d ${VALUE}`))]).toEqual([
        host,
        ["inside the cluster"],
      ]);
  });

  it("says none seen without a URL, and ignores other lines of a file", () => {
    expect(where(bash(`mytool ${VALUE}`))).toEqual(["none seen"]);
    expect(
      where(output("Read", `URL=https://a.example.com\nKEY=${VALUE}`)),
    ).toEqual(["none seen"]);
  });

  it("ignores a host that is not a plain host name", () => {
    for (const url of [
      "https://$HOST/x",
      "https://{host}/x",
      "https://us_er:pa/ss@a.example.com",
    ])
      expect([url, where(bash(`curl ${url} -d ${VALUE}`))]).toEqual([
        url,
        ["none seen"],
      ]);
  });

  it("hides a host that holds a matched value in any form", () => {
    const b64 = Buffer.from(VALUE).toString("base64").replace(/=+$/, "");
    const dotted = `${VALUE.slice(0, 10)}.${VALUE.slice(10)}`;
    for (const label of [
      VALUE,
      VALUE.toLowerCase(),
      VALUE.slice(3, 15),
      b64,
      dotted,
      encodeURIComponent(VALUE),
    ])
      expect([label, where(bash(`curl https://${label}.example.com`))]).toEqual(
        [label, ["public host"]],
      );
  });

  it("hides a host with a random-looking label or a public address", () => {
    for (const host of [
      "a8f3k2m9q7x1z5w4v6b0.example.com",
      "0123456789abcdef0123.example.com",
      "203.0.113.7",
      `${"a".repeat(90)}.example.com`,
    ])
      expect([host, where(bash(`curl https://${host}/`))]).toEqual([
        host,
        ["public host"],
      ]);
    expect(where(bash("curl https://api.github.com/"))).toEqual([
      "api.github.com",
    ]);
  });

  // Asked directly: destinationOf also hides labels that look like a token.
  it("finds a short run of each encoded form and of a split value", () => {
    const encoded = (v: string, form: BufferEncoding, from: number) =>
      Buffer.from(v)
        .toString(form)
        .slice(from, from + 10);
    for (const label of [
      encoded(VALUE, "base64", 4),
      encoded(VALUE, "hex", 6),
      "Zq7Rv.2Kd9W.m4Xt6",
    ])
      expect([label, guard(`${label.toLowerCase()}.example.com`)]).toEqual([
        label,
        true,
      ]);

    // Encodes with `+` or `-` in every run of 8, so only its own form matches.
    const symbols = "Qz7~~>Kd9>>Wm4~~Xt6>>Bn1";
    const symbolGuard = hostGuard([symbols]);
    for (const [form, label] of [
      ["base64", "3fn4+S2Q5P"],
      ["base64url", "3fn4-S2Q5P"],
    ] as const) {
      expect(encoded(symbols, form, 3)).toBe(label);
      expect([form, symbolGuard(`${label}.example.com`)]).toEqual([form, true]);
    }

    // The value's own dots and hyphens, left out of the host.
    expect(hostGuard(["Ab3-Cd4.Ef5-Gh6"])("ab3cd4ef5gh6.example.com")).toBe(
      true,
    );
    expect(guard("api.example.com")).toBe(false);
  });

  it("hides a host holding a short value or a compound value's secret", () => {
    const short = hostGuard(["Qz7!k", "admin:Pq8Rs2Tu6Vw"]);
    expect(short("qz7!k.example.com")).toBe(true);
    expect(short("pq8rs2tu6vw.example.com")).toBe(true);
    expect(short("api.example.com")).toBe(false);
  });
});

describe("the shape fact", () => {
  it("gives the length and whether it is words or random", () => {
    expect(shapeOf("correct horse battery staple")).toEqual({
      length: 28,
      look: "plain words",
    });
    expect(shapeOf("Password")).toEqual({ length: 8, look: "plain words" });
    expect(shapeOf(VALUE)).toEqual({
      length: VALUE.length,
      look: "random-looking",
    });
    for (const v of ["qzkfjwpvbnxmtrlq", "aB3dE6gH9jK2"])
      expect(shapeOf(v).look).not.toBe("plain words");
    expect(shapeOf("aaaa1111")).toEqual({ length: 8 });
  });
});

describe("the still-in-use fact", () => {
  const env = {
    HELD: VALUE,
    BROKERED: "broker-managed",
    SCOPED: "broker-managed:some-org",
    OTHER: "synthetic-other-Value-123456",
  };
  const old = "Mm4Nn7Bb2Vv9Cc5Xx1Zz8Ll3Kk6Jj0";

  it("is yes for a value the settings still hold", () => {
    expect(keyInUse(VALUE, ["HELD"], env)).toBe("yes");
    expect(keyInUse(VALUE, [], env)).toBe("yes");
    expect(keyInUse(VALUE, [], { URL_VAR: `https://u:${VALUE}@a.test` })).toBe(
      "yes",
    );
  });

  it("is not known, never no, when the broker holds the key", () => {
    for (const name of ["BROKERED", "SCOPED"])
      expect(keyInUse(old, [name], env)).toBe("not known");
    // No name to tie it to: any brokered credential could be this one.
    expect(keyInUse(old, [], env)).toBe("not known");
    expect(keyInUse(old, ["UNSET"], { HELD: VALUE })).toBe("not known");
  });

  it("is no when its variable holds another value", () => {
    expect(keyInUse(old, ["OTHER"], env)).toBe("no");
    expect(keyInUse(old, [], { HELD: VALUE })).toBe("no");
  });
});

const FACTS: KeyFacts = {
  programs: ["curl"],
  names: ["Authorization"],
  destinations: ["api.example.com"],
  length: 40,
  look: "random-looking",
  inUse: "yes",
};

describe("the verdict", () => {
  it("is real debt for the agent's own value, even plain words", () => {
    expect(verdictOf({ ...FACTS, look: "plain words" }, { own: true })).toEqual(
      { verdict: "real debt" },
    );
  });
  it("is false alarm for plain words that are not its own", () => {
    expect(
      verdictOf({ ...FACTS, look: "plain words", inUse: "no" }, { own: false }),
    ).toEqual({ verdict: "false alarm" });
  });
  it("is otherwise real debt with the open question", () => {
    const out = verdictOf({ ...FACTS, inUse: "no" }, { own: false });
    expect(out.verdict).toBe("real debt");
    expect(out.question).toContain("provider");
    expect(verdictOf(undefined, { own: false }).verdict).toBe("real debt");
  });
});

describe("stored facts", () => {
  it("keeps only values of the fixed lists", () => {
    expect(
      parseFacts({
        programs: ["curl", "synthetic text"],
        names: ["Authorization", "two words", 3],
        destinations: ["this machine", "has space", "a.example.com/path"],
        length: "40",
        look: "synthetic",
        missing: 5,
        inUse: "yes",
        extra: "dropped",
      }),
    ).toEqual({
      programs: ["curl"],
      names: ["Authorization"],
      destinations: ["this machine"],
      missing: 5,
      inUse: "yes",
    });
    for (const bad of [undefined, null, "x", {}, { inUse: "maybe" }])
      expect(parseFacts(bad)).toBeUndefined();
  });

  it("merges places seen and takes the newest state, bounded", () => {
    const merged = mergeFacts(
      {
        programs: ["other"],
        names: [],
        destinations: ["none seen"],
        inUse: "no",
      },
      FACTS,
    );
    expect(merged).toEqual({
      programs: ["curl"],
      names: ["Authorization"],
      destinations: ["api.example.com"],
      inUse: "no",
    });
    const many = mergeFacts(
      {
        ...FACTS,
        names: Array.from({ length: 30 }, (_, i) => `N_${i}`),
        destinations: Array.from({ length: 30 }, (_, i) => `h${i}.test`),
      },
      undefined,
    );
    expect(many.names.length).toBeLessThanOrEqual(5);
    expect(many.destinations.length).toBeLessThanOrEqual(5);
  });
});

describe("task evidence lines and criteria", () => {
  const group: LeakGroup = {
    envVar: "KEY_A",
    firstSeen: "t",
    sessions: ["s1"],
    places: 2,
    locations: [{ file: "s1.jsonl", line: 4 }],
    sources: ["command output"],
  };
  const text = (p: Record<string, unknown>) => p.description as string;
  const line = (p: Record<string, unknown>, label: string) =>
    text(p)
      .split("\n")
      .find((l) => l.startsWith(`${label}:`)) as string;
  const carries = (p: Record<string, unknown>) => {
    for (const label of ["Verdict", "Evidence", "Risk", "Recommendation"])
      expect(line(p, label)).toMatch(/: \S/);
    expect(line(p, "Recommendation")).toContain(" because ");
    const criteria = p.acceptanceCriteria as string[];
    expect(criteria.some((c) => c.startsWith("Test decision:"))).toBe(true);
    expect(p.complexity).toBe(1);
    expect(p.model).toBe("haiku");
  };

  it("puts them on an env-var task, with the facts", () => {
    const p = buildTaskPayload(group, { ...OPTS, facts: FACTS });
    carries(p);
    expect(p.hitl).toBe(true);
    expect(line(p, "Verdict")).toBe("Verdict: real debt");
    for (const part of [
      "s1.jsonl:4",
      "program: curl",
      "name: Authorization",
      "destination: api.example.com",
      "40 characters, random-looking",
      "still in use: yes",
    ])
      expect(line(p, "Evidence")).toContain(part);
    expect(line(p, "Recommendation")).toContain("still uses");
    expect(metaOf(p).facts).toEqual(FACTS);
  });

  it("says whether guessing the rest of a partial key is practical", () => {
    const of = (missing: number) =>
      line(
        buildTaskPayload(group, {
          ...OPTS,
          missing,
          facts: { ...FACTS, missing },
        }),
        "Recommendation",
      );
    expect(of(3)).toContain("guessing the other 3 characters is practical");
    expect(of(20)).toContain(
      "guessing the other 20 characters is not practical",
    );
  });

  it("recommends by whether the agent still uses the key", () => {
    const of = (inUse: KeyFacts["inUse"]) =>
      line(
        buildTaskPayload(group, {
          ...OPTS,
          byName: inUse !== "yes",
          facts: { ...FACTS, inUse },
        }),
        "Recommendation",
      );
    expect(of("yes")).toContain("because the agent still uses this key");
    expect(of("no")).toContain("because the agent no longer uses it");
    expect(of("not known")).toContain(
      "because the patrol cannot tell whether the agent still uses it",
    );
  });

  it("says where to replace a value that other settings hold", () => {
    const p = buildTaskPayload(group, {
      ...OPTS,
      byName: true,
      facts: FACTS,
      heldIn: [
        { name: "PLAIN_ONE", inEnvSettings: true, exposed: false },
        { name: "STORED_ONE", inEnvSettings: true, exposed: true },
        { name: "GH_TOKEN", inEnvSettings: false, exposed: false },
      ],
    });
    carries(p);
    expect(line(p, "Recommendation")).toContain(
      "now in `PLAIN_ONE`, `STORED_ONE`, `GH_TOKEN` with",
    );
    for (const step of [
      "- `PLAIN_ONE`: in the agent's env vars.",
      "- `STORED_ONE`: on the secret in the secrets store",
      "- `GH_TOKEN`: Set the new value with Replace on the Connections tab",
      "`rotate-leaked-key` does not apply: it would replace `KEY_A`",
    ])
      expect(text(p)).toContain(step);
  });

  it("states the open question of a value that is not the current one", () => {
    const p = buildTaskPayload(group, {
      ...OPTS,
      byName: true,
      facts: { ...FACTS, inUse: "no" },
    });
    expect(line(p, "Verdict")).toBe("Verdict: real debt");
    expect(line(p, "Open question")).toContain("provider");
  });

  it("only has a value no setting holds revoked, never its variable replaced", () => {
    const facts: KeyFacts = { ...FACTS, inUse: "no" };
    // Whatever kind of setting the variable is.
    for (const envVar of ["KEY_A", "GH_TOKEN"])
      for (const where of [{}, { exposed: true }, { inEnvSettings: false }]) {
        const p = buildTaskPayload(
          { ...group, envVar },
          { ...OPTS, ...where, byName: true, facts },
        );
        carries(p);
        expect(p.title).toBe(
          `Revoke leaked key: value found beside ${envVar} (agent-1)`,
        );
        expect(line(p, "Recommendation")).toContain("mark this task done");
        expect(line(p, "Risk")).toContain("revoking it breaks");
        expect(text(p)).toContain("2. Revoke the found value if it is not.");
        expect(text(p)).toContain(`Do not replace \`${envVar}\``);
        expect(text(p)).toContain("`rotate-leaked-key` does not apply");
        const all = JSON.stringify(p);
        for (const wrong of [
          "Mint a replacement",
          "Run `rotate-leaked-key",
          "new value",
          "Rotate leaked key",
        ])
          expect(all).not.toContain(wrong);
      }
  });

  const STILL_USED = "is this a key the agent still uses";
  const STILL_ACCEPTED = "does the provider still accept this value?";

  describe("title, question, recommendation, steps and criteria agree", () => {
    const ROTATE = {
      title: "Rotate leaked key: KEY_A (agent-1)",
      question: undefined,
      recommendation: "replace `KEY_A` now",
      steps: ["1. Mint a replacement for `KEY_A`", "Run `rotate-leaked-key"],
      criterion:
        "Wherever the agent still needs `KEY_A`, it holds the new value and works with it.",
      never: ["Do not replace", "Only if `KEY_A` stopped"],
    };
    const HELD_ELSEWHERE = {
      title: "Rotate leaked key: value found beside KEY_A (agent-1)",
      question: undefined,
      recommendation: "replace the found value now in `OTHER_ONE`",
      steps: ["1. Mint a replacement for the value held in `OTHER_ONE`"],
      criterion: "The agent works with the new value in `OTHER_ONE`.",
      never: ["Mint a replacement for `KEY_A`", "Run `rotate-leaked-key"],
    };
    const REVOKE = {
      title: "Revoke leaked key: value found beside KEY_A (agent-1)",
      question: STILL_ACCEPTED,
      recommendation: "check at the provider that the found value is revoked",
      steps: ["2. Revoke the found value", "Do not replace `KEY_A`"],
      criterion:
        "`KEY_A` was not replaced for this task, and the agent still works with it.",
      never: [
        "Mint a",
        "mint a",
        "Run `rotate-leaked-key",
        "was not replaced: it is",
      ],
    };
    const UNCERTAIN = {
      title: "Revoke leaked key: value found beside KEY_A (agent-1)",
      question: STILL_USED,
      recommendation: "replace `KEY_A` only if it stopped working",
      steps: [
        "revoke the found value at the provider if it is not revoked yet",
        "2. Check that the agent's `KEY_A` still works",
        "3. Only if `KEY_A` stopped working, mint a replacement",
        "- `KEY_A`: in the agent's env vars.",
        "Do not write over a `broker-managed` placeholder",
      ],
      criterion:
        "The agent works with `KEY_A`, which was replaced only if it stopped working once the found value was revoked.",
      never: [
        "Mint a replacement",
        "Run `rotate-leaked-key",
        "replace `KEY_A` now",
        "was not replaced: it is",
      ],
    };
    const falseAlarm = (replace: string) => ({
      title: "Check possible leak: value found beside KEY_A (agent-1)",
      question: undefined,
      recommendation: "cancel this task after checking one listed place",
      steps: ["2. If so, cancel this task.", replace],
      criterion:
        "A person checked a listed place and confirmed that the value is not a credential, or revoked it at the provider.",
      never: [
        "Treat the key as compromised",
        "int a replacement",
        "Run `rotate-leaked-key",
        "was not replaced: it is",
      ],
    });
    const other = [{ name: "OTHER_ONE", inEnvSettings: true, exposed: false }];
    const own = [{ name: "KEY_A", inEnvSettings: true, exposed: false }];
    const words = { look: "plain words" } as const;
    const facts = (inUse: KeyFacts["inUse"], more: Partial<KeyFacts> = {}) => ({
      facts: { ...FACTS, ...more, inUse },
    });
    const cases = [
      ["current value", facts("yes"), ROTATE],
      ["current value, words", facts("yes", words), ROTATE],
      ["current value, no facts", {}, ROTATE],
      ["piece", { missing: 9, ...facts("yes", { missing: 9 }) }, ROTATE],
      [
        "named, held here",
        { byName: true, heldIn: own, ...facts("yes") },
        ROTATE,
      ],
      [
        "named, held elsewhere",
        { byName: true, heldIn: other, ...facts("yes") },
        HELD_ELSEWHERE,
      ],
      [
        "named, words, held elsewhere",
        { byName: true, heldIn: other, ...facts("yes", words) },
        HELD_ELSEWHERE,
      ],
      ["named, no", { byName: true, ...facts("no") }, REVOKE],
      ["named, not known", { byName: true, ...facts("not known") }, UNCERTAIN],
      ["named, no facts", { byName: true }, UNCERTAIN],
      [
        "named, no, words",
        { byName: true, ...facts("no", words) },
        falseAlarm("Do not replace `KEY_A`: it holds another value."),
      ],
      [
        "named, not known, words",
        { byName: true, ...facts("not known", words) },
        falseAlarm("Replace `KEY_A` only if it stops working after that."),
      ],
    ] as const;
    // An earlier run found the then current value, already filed once before.
    const open = {
      id: "t1",
      status: "pending",
      title: "Rotate leaked key: KEY_A (agent-1)",
      metadata: {
        leakPatrol: {
          agentId: "agent-1",
          envVar: "KEY_A",
          notReplaced: ["t0"],
          facts: FACTS,
        },
      },
    };

    for (const [name, opts, want] of cases)
      for (const [kind, build] of [
        ["new task", () => buildTaskPayload(group, { ...OPTS, ...opts })],
        ["update", () => buildEnvTaskUpdate(open, group, { ...OPTS, ...opts })],
      ] as const)
        it(`${name}: ${kind}`, () => {
          const p = build();
          carries(p);
          expect(p.title).toBe(want.title);
          if (want.question)
            expect(line(p, "Open question")).toContain(want.question);
          else expect(line(p, "Open question")).toBeUndefined();
          expect(line(p, "Recommendation")).toContain(want.recommendation);
          const steps = text(p).split("## Human steps")[1];
          for (const step of want.steps) expect(steps).toContain(step);
          expect(p.acceptanceCriteria).toContain(want.criterion);
          for (const wrong of want.never)
            expect(JSON.stringify(p)).not.toContain(wrong);
        });

    it("says where the uncertain variable is set, whatever kind it is", () => {
      for (const [envVar, where, place] of [
        ["KEY_A", { exposed: true }, "on the secret in the secrets store"],
        ["KEY_A", { inEnvSettings: false }, "where it is set"],
        ["GH_TOKEN", {}, "Set the new value with Replace"],
      ] as const)
        expect(
          text(
            buildTaskPayload(
              { ...group, envVar },
              { ...OPTS, ...where, byName: true, ...facts("not known") },
            ),
          ),
        ).toContain(`   - \`${envVar}\`: ${place}`);
    });
  });

  it("merges the stored places of an env-var task and takes the new state", () => {
    const open = {
      id: "t1",
      status: "pending",
      metadata: {
        leakPatrol: {
          agentId: "agent-1",
          envVar: "KEY_A",
          facts: {
            ...FACTS,
            programs: ["git" as const],
            names: ["OLD_NAME"],
            destinations: ["old.example.com"],
          },
        },
      },
    };
    const p = buildEnvTaskUpdate(open, group, {
      ...OPTS,
      byName: true,
      facts: { ...FACTS, inUse: "no" },
    });
    expect(metaOf(p).facts).toMatchObject({
      programs: ["curl", "git"],
      names: ["Authorization", "OLD_NAME"],
      destinations: ["api.example.com", "old.example.com"],
      inUse: "no",
    });
    expect(line(p, "Evidence")).toContain("program: curl, git");
  });

  it("states the risk by whether the agent still uses the key", () => {
    const of = (inUse: KeyFacts["inUse"]) =>
      line(
        buildTaskPayload(group, {
          ...OPTS,
          byName: inUse !== "yes",
          facts: { ...FACTS, inUse },
        }),
        "Risk",
      );
    expect(of("yes")).toContain("replacing it breaks whatever holds the old");
    expect(of("no")).toContain("breaks anything outside the agent that still");
    expect(of("not known")).toContain("which may be the agent");
  });

  it("puts them on a rule task, per key", () => {
    for (const [inUse, question] of [
      ["not known", STILL_USED],
      ["no", STILL_ACCEPTED],
    ] as const) {
      const [grouped] = groupByRule(
        [finding("github-pat", "s1.jsonl", 1)],
        () => ({ ...FACTS, inUse }),
      );
      const p = buildRuleTaskPayload(grouped as GitleaksGroup, OPTS);
      carries(p);
      expect(line(p, "Verdict")).toBe("Verdict: real debt");
      expect(line(p, "Open question")).toContain(question);
      expect(text(p)).toContain(`still in use: ${inUse}`);
      expect(metaOf(p).keys?.[0]?.facts?.inUse).toBe(inUse);
    }
  });

  it("merges the stored places of a key found again and takes its new state", () => {
    const [grouped] = groupByRule(
      [finding("github-pat", "s2.jsonl", 1)],
      () => ({
        ...FACTS,
        names: ["NEW_NAME"],
        destinations: ["new.example.com"],
        inUse: "no",
      }),
    );
    const stored = {
      kind: "GitHub personal access token",
      source: "message",
      count: 2,
      example: "s0.jsonl:1",
      fingerprint: printOf(tokenFor("Lm2Pz")),
      facts: {
        ...FACTS,
        programs: ["git" as const],
        names: ["OLD_NAME"],
        destinations: ["old.example.com"],
        length: 12,
      },
    };
    const patch = buildRuleTaskUpdate(
      ruleTask({ keys: [stored] }),
      grouped as GitleaksGroup,
      OPTS,
    );
    expect(metaOf(patch).keys).toHaveLength(1);
    expect(metaOf(patch).keys?.[0]).toMatchObject({
      count: 3,
      facts: {
        programs: ["curl", "git"],
        names: ["NEW_NAME", "OLD_NAME"],
        destinations: ["new.example.com", "old.example.com"],
        length: 40,
        inUse: "no",
      },
    });
    expect(text(patch)).toContain("still in use: no");
    expect(text(patch)).not.toContain("still in use: yes");
    // No longer in use, so the question and advice change with it.
    expect(line(patch, "Open question")).toContain(STILL_ACCEPTED);
    expect(line(patch, "Recommendation")).not.toContain("still in use first");
  });

  it("puts the key still in use first on a rule task", () => {
    const facts = [{ ...FACTS, inUse: "not known" as const }, FACTS];
    let at = 0;
    const [grouped] = groupByRule(
      ["n1", "n2"].map((seed, i) =>
        finding("github-pat", "s1.jsonl", i + 1, null, tokenFor(seed)),
      ),
      () => facts[at++] as KeyFacts,
    );
    const p = buildRuleTaskPayload(grouped as GitleaksGroup, OPTS);
    carries(p);
    expect(
      metaOf(p)
        .keys?.map((k) => k.facts?.inUse)
        .sort(),
    ).toEqual(["not known", "yes"]);
    expect(line(p, "Verdict")).toBe("Verdict: real debt");
    expect(line(p, "Open question")).toBeUndefined();
    expect(line(p, "Recommendation")).toContain(
      "replace the keys listed as still in use first",
    );
  });

  it("calls a rule task of plain words a false alarm", () => {
    const [grouped] = groupByRule(
      [finding("github-pat", "s1.jsonl", 1)],
      () => ({ ...FACTS, look: "plain words", inUse: "no" }),
    );
    const p = buildRuleTaskPayload(grouped as GitleaksGroup, OPTS);
    carries(p);
    expect(line(p, "Verdict")).toBe("Verdict: false alarm");
    expect(line(p, "Recommendation")).toBe(
      "Recommendation: cancel this task after checking one listed place because every value found is plain words, not a key.",
    );
    expect((p.acceptanceCriteria as string[])[0]).toBe(
      "A person checked a listed place and confirmed that the value is not a credential, or revoked it at the provider.",
    );
    expect(text(p)).toContain("2. If so, cancel this task.");
    expect(text(p)).not.toContain("Revoke each one");
  });

  it("does not call keys it cannot list a false alarm", () => {
    const [grouped] = groupByRule(manyKeys(21, 0), () => ({
      ...FACTS,
      look: "plain words",
      inUse: "no",
    }));
    const p = buildRuleTaskPayload(grouped as GitleaksGroup, OPTS);
    expect(metaOf(p).keys).toHaveLength(20);
    expect(metaOf(p).keyCount).toBe(21);
    expect(line(p, "Verdict")).toBe("Verdict: real debt");
    expect(line(p, "Open question")).toContain("not listed here");
  });

  it("checks the hosts a rule task stored again", () => {
    const [grouped] = groupByRule([finding("github-pat", "s2.jsonl", 1)]);
    const host = `${VALUE.slice(0, 10).toLowerCase()}.example.com`;
    const stored = {
      kind: "GitHub personal access token",
      source: "message",
      count: 1,
      example: "s0.jsonl:1",
      facts: { ...FACTS, destinations: [host] },
    };
    const patch = buildRuleTaskUpdate(
      ruleTask({ keys: [stored] }),
      grouped as GitleaksGroup,
      { ...OPTS, guard: hostGuard([VALUE]) },
    );
    expect(metaOf(patch).keys?.[1]?.facts?.destinations).toEqual([
      "public host",
    ]);
    expect(JSON.stringify(patch)).not.toContain(host);
  });

  it("updates tasks filed before the facts existed", () => {
    const old = {
      kind: "GitHub personal access token",
      source: "message",
      count: 1,
      example: "s0.jsonl:1",
    };
    const [grouped] = groupByRule(
      [finding("github-pat", "s2.jsonl", 1)],
      () => ({ ...FACTS, look: "plain words", inUse: "no" }),
    );
    const patch = buildRuleTaskUpdate(
      ruleTask({ keys: [old] }),
      grouped as GitleaksGroup,
      OPTS,
    );
    carries(patch);
    // The older key was never looked at, so it is not called a false alarm.
    expect(line(patch, "Verdict")).toBe("Verdict: real debt");
    expect(text(patch)).toContain("facts not recorded");
  });
});

describe("the size of a rule task with facts", () => {
  it("stays within the store limit at its fullest", () => {
    const wide = (i: number): KeyFacts => ({
      ...FACTS,
      programs: ["env or printenv", "file read", "kubectl"],
      names: [0, 1, 2].map((n) => `${"N".repeat(70)}_${n}_${i}`),
      destinations: [0, 1, 2].map((n) => `${"abc-".repeat(17)}${n}${i}.test`),
    });
    let at = 0;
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
      () => wide(at++),
    );
    const patch = buildRuleTaskUpdate(
      ruleTask({
        fingerprints: Array.from({ length: MAX_FINGERPRINTS }, (_, i) =>
          printOf(tokenFor(`old${i}`)),
        ),
      }),
      group as GitleaksGroup,
      OPTS,
    );
    expect(JSON.stringify(patch.metadata).length).toBeLessThan(50_000);
    expect((patch.description as string).length).toBeLessThan(50_000);
    expect(metaOf(patch).keys?.map((k) => k.facts?.inUse)).toEqual(
      Array(20).fill("yes"),
    );
  });
});

describe("selectTranscripts", () => {
  const since = "2026-02-01T00:00:00Z";
  const at = Date.parse(since);
  const mtimes: Record<string, number> = {
    "/p/old": at - 1,
    "/p/same": at,
    "/p/new": at + 1,
  };
  const files = Object.keys(mtimes);
  const mtimeMs = (f: string) => {
    const ms = mtimes[f];
    if (ms === undefined) throw new Error("EACCES");
    return ms;
  };

  it("keeps the files changed after the last completed run", () => {
    expect(selectTranscripts(files, since, mtimeMs)).toEqual(["/p/new"]);
  });

  it("keeps a file whose date cannot be read", () => {
    expect(
      selectTranscripts([...files, "/p/unknown"], since, mtimeMs),
    ).toEqual(["/p/new", "/p/unknown"]);
  });

  it("keeps every file with no last completed run, without reading dates", () => {
    const never = () => {
      throw new Error("not to be called");
    };
    expect(selectTranscripts(files, undefined, never)).toEqual(files);
  });

  it("keeps every file when the start time cannot be parsed", () => {
    expect(selectTranscripts(files, "yesterday", mtimeMs)).toEqual(files);
  });
});
