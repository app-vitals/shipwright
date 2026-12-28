import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../mcp-server.ts";
import { fakeContext } from "../testing.ts";
import { prGetTool } from "./pr-get.ts";

type Obj = Record<string, unknown>;

const MERGED_PR: Obj = {
  id: "pr-1",
  accountId: "a1",
  repo: "org/x",
  prNumber: 7,
  title: "Add thing",
  state: "merged",
  reviewState: "approved",
  blocked: false,
  origin: "shipwright",
  taskId: "T-1",
  commitsAtOpen: 2,
  commitsAtMerge: 2,
  prCreatedAt: "2026-12-01T00:00:00.000Z",
  mergedAt: "2026-12-02T00:00:00.000Z",
  verdictOutcome: "missed",
  verdictCommits: "pass",
  verdictCi: "miss",
  verdictReview: "pass",
  verdictMissedParts: ["ci"],
  verdictEvaluatedAt: "2026-12-02T01:00:00.000Z",
  findings: [
    {
      ref: "src/a.ts:10",
      disposition: "resolved",
      source: "review",
      evidence: "fixed in abc",
      at: "2026-12-01T12:00:00.000Z",
    },
  ],
};

const CI_RESULTS = [
  {
    commitSha: "abc",
    workflowName: "CI",
    phase: "pre_merge",
    firstConclusion: "failure",
    finalConclusion: "failure",
    attemptCount: 2,
    verdict: "real",
    classification: null,
    failedJobNames: ["unit-tests"],
  },
  {
    commitSha: "abc",
    workflowName: "Lint",
    phase: "pre_merge",
    firstConclusion: "failure",
    finalConclusion: "success",
    attemptCount: 2,
    verdict: "flake",
    classification: "infra-flake",
    failedJobNames: null,
  },
];

const PASSES = [
  {
    passKey: "commit:abc",
    commitSha: "abc",
    reviewCycle: null,
    verdict: "COMMENT",
    totalFindings: 1,
    createdAt: "2026-12-01T10:00:00.000Z",
    outcomes: [
      {
        reviewerType: "code-reviewer",
        model: "opus",
        returnedCount: 3,
        survivedCount: 1,
        postedCount: 1,
      },
      {
        reviewerType: "security-reviewer",
        model: "opus",
        returnedCount: 0,
        survivedCount: 0,
        postedCount: 0,
      },
    ],
    findings: [
      {
        id: "rf-1",
        reviewers: ["code-reviewer"],
        verification: "verified",
        posted: true,
        file: "src/a.ts",
        line: 10,
        title: "Null deref",
        severity: "important",
        category: "correctness",
        confidence: 90,
        outcome: "fixed",
        originalText: "private code",
      },
    ],
  },
  {
    passKey: "commit:def",
    commitSha: "def",
    reviewCycle: null,
    verdict: "APPROVE",
    totalFindings: 0,
    createdAt: "2026-12-01T20:00:00.000Z",
    outcomes: [
      {
        reviewerType: "code-reviewer",
        model: "opus",
        returnedCount: 0,
        survivedCount: 0,
        postedCount: 0,
      },
    ],
    findings: [],
  },
];

const EVENTS = [
  {
    field: "reviewState",
    oldValue: "pending",
    newValue: "approved",
    actor: "agent-1",
    method: "complete",
    at: "2026-12-01T21:00:00.000Z",
  },
];

interface Opts {
  pr?: Obj | null;
  prsFound?: Obj[];
  /** `/prs` rows filtered by the `accountId` query param (all when absent). */
  prsByAccount?: Obj[];
  /** The linked task the expansion returns (null = none). */
  task?: Obj | null;
  /** Set `eventsTruncated` on the expansion. */
  eventsTruncated?: boolean;
}

async function setup(opts: Opts = {}) {
  const requests: URL[] = [];
  const pr = opts.pr === undefined ? MERGED_PR : opts.pr;
  const json = (b: unknown, status = 200) =>
    new Response(JSON.stringify(b), { status });
  const fetchImpl = (async (url: string) => {
    const u = new URL(url);
    requests.push(u);
    const p = u.pathname;
    if (p === "/metrics/accounts") {
      return json({ accounts: [{ id: "a1", name: "Acme" }] });
    }
    if (p === "/prs") {
      const accountId = u.searchParams.get("accountId");
      const byAccount = opts.prsByAccount?.filter(
        (r) => !accountId || r.accountId === accountId,
      );
      const found =
        byAccount ??
        opts.prsFound ??
        (pr &&
        u.searchParams.get("repo") === pr.repo &&
        u.searchParams.get("prNumber") === String(pr.prNumber)
          ? [{ id: pr.id, accountId: pr.accountId }]
          : []);
      return json({ prs: found, total: found.length, nextCursor: null });
    }
    if (pr && p === `/prs/${pr.id}`) {
      const task =
        opts.task === undefined
          ? {
              id: "T-1",
              title: "Do the thing",
              status: "merged",
              session: "my-session",
              repo: "org/x",
              pr: 7,
            }
          : opts.task;
      return json({
        ...pr,
        expanded: {
          task,
          ci: CI_RESULTS,
          passes: PASSES,
          events: EVENTS,
          eventsTruncated: opts.eventsTruncated ?? false,
        },
      });
    }
    return json({ error: "not found" }, 404);
  }) as unknown as typeof fetch;
  const server = createMcpServer({
    tools: [prGetTool],
    context: fakeContext(fetchImpl),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (args: Obj) => {
    const r = (await client.callTool({
      name: "pr_get",
      arguments: args,
    })) as { isError?: boolean; content: { text: string }[] };
    const text = r.content[0].text;
    return {
      isError: !!r.isError,
      text,
      env: r.isError ? null : JSON.parse(text),
    };
  };
  return { call, requests };
}

describe("pr_get", () => {
  it("explains a merged PR that missed on a failed CI part", async () => {
    const { call, requests } = await setup();
    const { env, isError } = await call({ pr: "org/x#7" });
    expect(isError).toBe(false);
    const d = env.data;
    expect(d.pr).toMatchObject({
      id: "pr-1",
      repo: "org/x",
      prNumber: 7,
      state: "merged",
    });
    expect(d.verdict).toEqual({
      outcome: "missed",
      commits: "pass",
      ci: "miss",
      review: "pass",
      missedParts: ["ci"],
      evaluatedAt: "2026-12-02T01:00:00.000Z",
    });
    expect(d.verdict.missedParts).toContain("ci");
    expect(d.commits).toEqual({ atOpen: 2, atMerge: 2 });
    expect(d.task).toMatchObject({ id: "T-1", status: "merged" });
    expect(d.session).toEqual({ slug: "my-session" });

    const real = d.ciResults.find((r: Obj) => r.workflowName === "CI");
    expect(real).toMatchObject({
      firstConclusion: "failure",
      finalConclusion: "failure",
      attemptCount: 2,
      verdict: "real",
      failedJobNames: ["unit-tests"],
    });
    const flake = d.ciResults.find((r: Obj) => r.workflowName === "Lint");
    expect(flake.verdict).toBe("flake");
    // One lookup plus one expanded read, no per-part calls.
    expect(
      requests.filter((u) => u.pathname !== "/metrics/accounts"),
    ).toHaveLength(2);
    const read = requests.find((u) => u.pathname === "/prs/pr-1");
    expect(read?.searchParams.get("expand")).toBe("task,ci,passes,events");
  });

  it("groups review passes per reviewer and lists findings with outcome", async () => {
    const { call } = await setup();
    const { env } = await call({ pr: "org/x#7" });
    const reviewers = env.data.reviewers as Obj[];
    const code = reviewers.find((r) => r.reviewerType === "code-reviewer");
    expect(code).toMatchObject({ passes: 2, returned: 3, posted: 1 });
    expect(reviewers.map((r) => r.reviewerType).sort()).toEqual([
      "code-reviewer",
      "security-reviewer",
    ]);
    expect(env.data.reviewPasses).toHaveLength(2);
    expect(env.data.findings).toEqual([
      expect.objectContaining({
        title: "Null deref",
        severity: "important",
        category: "correctness",
        confidence: 90,
        outcome: "fixed",
        passKey: "commit:abc",
      }),
    ]);
    // Never leak the privacy-rewritten original text.
    expect(JSON.stringify(env)).not.toContain("private code");
    expect(env.data.findingDispositions[0]).toMatchObject({
      ref: "src/a.ts:10",
      disposition: "resolved",
    });
  });

  it("returns ordered events", async () => {
    const { call } = await setup();
    const { env } = await call({ pr: "org/x#7" });
    expect(env.data.events).toEqual([
      expect.objectContaining({
        field: "reviewState",
        newValue: "approved",
        method: "complete",
      }),
    ]);
  });

  it("reports an unknown PR as an input error", async () => {
    const { call } = await setup({ pr: null });
    const { env, text, isError } = await call({ pr: "org/x#99" });
    expect(isError).toBe(true);
    expect(env).toBeNull();
    expect(text).toContain("org/x#99");
  });

  it("asks for an account when the PR exists in several", async () => {
    const { call } = await setup({
      prsFound: [
        { id: "pr-1", accountId: "a1" },
        { id: "pr-2", accountId: "a2" },
      ],
    });
    const { isError, text } = await call({ pr: "org/x#7" });
    expect(isError).toBe(true);
    expect(text).toContain("account");
  });

  it("scopes the lookup to the chosen account", async () => {
    const { call, requests } = await setup({
      prsByAccount: [
        { id: "pr-1", accountId: "a1" },
        { id: "pr-2", accountId: "a2" },
      ],
    });
    const { env, isError } = await call({ pr: "org/x#7", account: "a1" });
    expect(isError).toBe(false);
    expect(env.data.pr.id).toBe("pr-1");
    const lookup = requests.find((u) => u.pathname === "/prs");
    expect(lookup?.searchParams.get("accountId")).toBe("a1");
  });

  it("leaves task and session null when no task is linked", async () => {
    const { call } = await setup({
      pr: { ...MERGED_PR, taskId: null },
      task: null,
    });
    const { env, isError } = await call({ pr: "org/x#7" });
    expect(isError).toBe(false);
    expect(env.data.task).toBeNull();
    expect(env.data.session).toBeNull();
  });

  it("notes when the expanded events were truncated", async () => {
    const { call } = await setup({ eventsTruncated: true });
    const { env } = await call({ pr: "org/x#7" });
    expect(env.notes.join(" ")).toContain("Events capped");
  });

  it("rejects a malformed pr reference", async () => {
    const { call } = await setup();
    expect((await call({ pr: "org/x" })).isError).toBe(true);
    expect((await call({ pr: "x#7" })).isError).toBe(true);
  });
});
