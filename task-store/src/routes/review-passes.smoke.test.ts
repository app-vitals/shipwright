/**
 * task-store/src/routes/review-passes.smoke.test.ts
 *
 * Route contracts for POST and GET /prs/:id/review-passes
 * (quality-recording-2.1) via in-process app.request(). The PR and review-pass
 * services are in-memory doubles; the review-pass double records its calls and
 * keys passes the way the real service does.
 *
 * Covers:
 *   - POST 201 on a new pass, 200 on a resend of the same pass; the service
 *     gets the parsed body (findings defaulting to [])
 *   - POST 400 on: no commitSha or reviewCycle, no outcomes, a negative count,
 *     an unknown verdict, an unknown verification state, a reviewer listed
 *     twice, a finding with no reviewers — and the service is never called
 *   - POST/GET 404 on an unknown PR and for an agent token of another account
 *   - GET returns { passes } and passes ?commitSha / ?reviewCycle through;
 *     400 on a non-integer reviewCycle
 */

import { describe, expect, it } from "bun:test";
import {
  assertCanAccessPullRequest,
  type Principal,
} from "../access-policy.ts";
import { createTaskStoreApp } from "../app.ts";
import { NotFoundError } from "../errors.ts";
import type { PullRequest } from "../index.ts";
import type { PullRequestServiceLike } from "../pull-request-service.ts";
import {
  MAX_ORIGINAL_TEXT_LENGTH,
  type ReviewFindingInput,
  type ReviewPassInput,
  reviewPassKey,
} from "../review-pass.ts";
import type {
  ListReviewPassesFilter,
  ReviewPass,
  ReviewPassServiceLike,
} from "../review-pass-service.ts";
import type { SessionServiceLike } from "../session-service.ts";
import type { TaskServiceLike } from "../task-service.ts";
import type { TokenServiceLike } from "../token-service.ts";

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";
const REPO = "org/repo";
const ACCOUNT_A = "acct-a";
const ACCOUNT_B = "acct-b";

function notImplemented<T extends object>(overrides: Partial<T>): T {
  return new Proxy(overrides as T, {
    get(target, name) {
      if (name in target) return target[name as keyof T];
      return async () => {
        throw new Error(`${String(name)} not implemented`);
      };
    },
  });
}

function makePr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    id: "pr-a",
    accountId: ACCOUNT_A,
    repo: REPO,
    prNumber: 7,
    ...overrides,
  } as PullRequest;
}

const PASS: ReviewPassInput = {
  commitSha: "sha-1",
  verdict: "COMMENT",
  totalFindings: 1,
  outcomes: [
    {
      reviewerType: "shipwright:code-reviewer",
      model: "opus",
      returnedCount: 2,
      survivedCount: 1,
      postedCount: 1,
    },
    {
      reviewerType: "example:test-reviewer",
      model: "sonnet",
      returnedCount: 0,
      survivedCount: 0,
      postedCount: 0,
    },
  ],
  findings: [
    {
      reviewers: ["shipwright:code-reviewer", "example:test-reviewer"],
      verification: "verified",
      posted: true,
      file: "src/a.ts",
      line: 4,
      title: "Missing null check",
      commentId: "901",
    },
  ],
};

const NO_SIBLING_USAGE = {
  siblingMode: null,
  siblingsOffered: [],
  privateScanStatus: null,
  privateScanReason: null,
  privateScanMs: null,
  pluginVersion: null,
  stampModel: null,
};

function makeApp() {
  const prs = [makePr(), makePr({ id: "pr-b", accountId: ACCOUNT_B })];
  const recordCalls: Array<{ id: string; input: ReviewPassInput }> = [];
  const listCalls: Array<{ id: string; filter?: ListReviewPassesFilter }> = [];
  const stored = new Set<string>();
  let storedPasses: ReviewPass[] = [];
  const ids = new Map<string, string>();
  const setCalls: Array<{
    id: string;
    passKey: string;
    githubReviewId: string;
  }> = [];

  const reviewPassService: ReviewPassServiceLike = {
    async record(_principal, id, input) {
      recordCalls.push({ id, input });
      const passKey = reviewPassKey(input) as string;
      const created = !stored.has(`${id}|${passKey}`);
      stored.add(`${id}|${passKey}`);
      const pass: ReviewPass = {
        prRecordId: id,
        passKey,
        commitSha: input.commitSha ?? null,
        reviewCycle: input.reviewCycle ?? null,
        verdict: input.verdict,
        totalFindings: input.totalFindings,
        githubReviewId: null,
        ...NO_SIBLING_USAGE,
        createdAt: new Date("2026-12-12T12:00:00.000Z"),
        outcomes: [],
        findings: [],
      };
      return { pass, created };
    },
    async list(_principal, id, filter) {
      listCalls.push({ id, filter });
      return storedPasses.filter((p) => p.prRecordId === id);
    },
    async setGithubReviewId(_principal, id, passKey, githubReviewId) {
      setCalls.push({ id, passKey, githubReviewId });
      if (!stored.has(`${id}|${passKey}`)) {
        throw new NotFoundError("review pass not found");
      }
      const existing = ids.get(`${id}|${passKey}`);
      if (existing === undefined) ids.set(`${id}|${passKey}`, githubReviewId);
      return {
        prRecordId: id,
        passKey,
        commitSha: null,
        reviewCycle: null,
        verdict: "COMMENT",
        totalFindings: 1,
        githubReviewId: ids.get(`${id}|${passKey}`) as string,
        ...NO_SIBLING_USAGE,
        createdAt: new Date("2026-12-12T12:00:00.000Z"),
        outcomes: [],
        findings: [],
      };
    },
  };

  const app = createTaskStoreApp({
    taskService: notImplemented<TaskServiceLike>({}),
    tokenService: notImplemented<TokenServiceLike>({
      async validate(raw: string) {
        if (raw === ADMIN_TOKEN) return { id: "tok-1", agentId: null };
        if (raw === AGENT_TOKEN) return { id: "tok-2", agentId: "agent-1" };
        return null;
      },
    }),
    sessionService: notImplemented<SessionServiceLike>({}),
    pullRequestService: notImplemented<PullRequestServiceLike>({
      async get(principal: Principal, id: string) {
        const row = prs.find((p) => p.id === id) ?? null;
        if (row) assertCanAccessPullRequest(principal, row);
        return row;
      },
    }),
    reviewPassService,
    scopeResolver: async () => ({ repos: [REPO], accountId: ACCOUNT_A }),
  });
  return {
    app,
    recordCalls,
    listCalls,
    setCalls,
    setStored: (passes: ReviewPass[]) => {
      storedPasses = passes;
    },
  };
}

type App = ReturnType<typeof makeApp>["app"];

function post(app: App, path: string, body: unknown, token = ADMIN_TOKEN) {
  return app.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function get(app: App, path: string, token = ADMIN_TOKEN) {
  return app.request(path, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

describe("POST /prs/:id/review-passes", () => {
  it("201 on a new pass, 200 on a resend; the service gets the body", async () => {
    const { app, recordCalls } = makeApp();
    const first = await post(app, "/prs/pr-a/review-passes", PASS);
    expect(first.status).toBe(201);
    const body = (await first.json()) as { passKey: string; verdict: string };
    expect(body.passKey).toBe("commit:sha-1");
    expect(body.verdict).toBe("COMMENT");

    const again = await post(app, "/prs/pr-a/review-passes", PASS);
    expect(again.status).toBe(200);

    expect(recordCalls).toHaveLength(2);
    expect(recordCalls[0]?.id).toBe("pr-a");
    expect(recordCalls[0]?.input).toEqual(PASS);
  });

  it("passes a finding's originalText to the service and rejects an oversized one", async () => {
    const { app, recordCalls } = makeApp();
    const f = PASS.findings[0] as ReviewFindingInput;
    const ok = await post(app, "/prs/pr-a/review-passes", {
      ...PASS,
      findings: [{ ...f, originalText: "let x = secret;" }],
    });
    expect(ok.status).toBe(201);
    expect(recordCalls[0]?.input.findings[0]?.originalText).toBe(
      "let x = secret;",
    );
    const tooBig = await post(app, "/prs/pr-a/review-passes", {
      ...PASS,
      findings: [
        { ...f, originalText: "x".repeat(MAX_ORIGINAL_TEXT_LENGTH + 1) },
      ],
    });
    expect(tooBig.status).toBe(400);
    expect(recordCalls).toHaveLength(1);
  });

  it("accepts a cycle-keyed clean pass and defaults findings to []", async () => {
    const { app, recordCalls } = makeApp();
    const res = await post(app, "/prs/pr-a/review-passes", {
      reviewCycle: 0,
      verdict: "APPROVE",
      totalFindings: 0,
      outcomes: [
        {
          reviewerType: "shipwright:code-reviewer",
          returnedCount: 0,
          survivedCount: 0,
          postedCount: 0,
        },
      ],
    });
    expect(res.status).toBe(201);
    expect(recordCalls[0]?.input.findings).toEqual([]);
    expect(recordCalls[0]?.input.reviewCycle).toBe(0);
  });

  const outcome = PASS.outcomes[0];
  const finding = PASS.findings[0];
  const BAD: Array<[string, unknown]> = [
    ["no commitSha or reviewCycle", { ...PASS, commitSha: undefined }],
    ["no outcomes", { ...PASS, outcomes: [] }],
    [
      "a negative count",
      { ...PASS, outcomes: [{ ...outcome, returnedCount: -1 }] },
    ],
    ["a non-integer count", { ...PASS, totalFindings: 1.5 }],
    ["an unknown verdict", { ...PASS, verdict: "LGTM" }],
    [
      "an unknown verification state",
      { ...PASS, findings: [{ ...finding, verification: "maybe" }] },
    ],
    ["a reviewer listed twice", { ...PASS, outcomes: [outcome, outcome] }],
    [
      "a finding with no reviewers",
      { ...PASS, findings: [{ ...finding, reviewers: [] }] },
    ],
    [
      "a finding with no title",
      { ...PASS, findings: [{ ...finding, title: "" }] },
    ],
  ];
  for (const [name, body] of BAD) {
    it(`400 on ${name}, service not called`, async () => {
      const { app, recordCalls } = makeApp();
      const res = await post(app, "/prs/pr-a/review-passes", body);
      expect(res.status).toBe(400);
      expect(recordCalls).toHaveLength(0);
    });
  }

  it("404 on an unknown PR", async () => {
    const { app, recordCalls } = makeApp();
    const res = await post(app, "/prs/nope/review-passes", PASS);
    expect(res.status).toBe(404);
    expect(recordCalls).toHaveLength(0);
  });

  it("404 when an agent token's account differs from the PR's", async () => {
    const { app, recordCalls } = makeApp();
    const res = await post(app, "/prs/pr-b/review-passes", PASS, AGENT_TOKEN);
    expect(res.status).toBe(404);
    expect(recordCalls).toHaveLength(0);
  });

  it("an agent token may write its own account's PR", async () => {
    const { app } = makeApp();
    const res = await post(app, "/prs/pr-a/review-passes", PASS, AGENT_TOKEN);
    expect(res.status).toBe(201);
  });
});

describe("sibling usage fields (review-siblings-safe-rollout-1.2)", () => {
  const USAGE = {
    siblingMode: "available",
    siblingsOffered: ["org/sibling"],
    privateScanStatus: "clean",
    privateScanReason: "no private names found",
    privateScanDurationMs: 1200,
  };

  it("POST passes the fields to the service", async () => {
    const { app, recordCalls } = makeApp();
    const f = PASS.findings[0] as ReviewFindingInput;
    const o = PASS.outcomes[0] as ReviewPassInput["outcomes"][number];
    const res = await post(app, "/prs/pr-a/review-passes", {
      ...PASS,
      ...USAGE,
      outcomes: [{ ...o, siblingsOpened: ["org/sibling"] }],
      findings: [{ ...f, advisory: true, siblingsRelied: ["org/sibling"] }],
    });
    expect(res.status).toBe(201);
    const input = recordCalls[0]?.input;
    expect(input).toMatchObject(USAGE);
    expect(input?.outcomes[0]?.siblingsOpened).toEqual(["org/sibling"]);
    expect(input?.findings[0]?.advisory).toBe(true);
    expect(input?.findings[0]?.siblingsRelied).toEqual(["org/sibling"]);
  });

  it("POST passes severity, category and confidence to the service", async () => {
    const { app, recordCalls } = makeApp();
    const f = PASS.findings[0] as ReviewFindingInput;
    const res = await post(app, "/prs/pr-a/review-passes", {
      ...PASS,
      findings: [
        {
          ...f,
          severity: "critical",
          category: "anything-goes",
          confidence: 88,
        },
      ],
    });
    expect(res.status).toBe(201);
    expect(recordCalls[0]?.input.findings[0]).toMatchObject({
      severity: "critical",
      category: "anything-goes",
      confidence: 88,
    });
  });

  it("POST passes threadId to the service and 400s on an empty one", async () => {
    const { app, recordCalls } = makeApp();
    const f = PASS.findings[0] as ReviewFindingInput;
    const ok = await post(app, "/prs/pr-a/review-passes", {
      ...PASS,
      findings: [{ ...f, threadId: "PRRT_kwDOabc123" }],
    });
    expect(ok.status).toBe(201);
    expect(recordCalls[0]?.input.findings[0]?.threadId).toBe("PRRT_kwDOabc123");
    const bad = await post(app, "/prs/pr-a/review-passes", {
      ...PASS,
      findings: [{ ...f, threadId: "" }],
    });
    expect(bad.status).toBe(400);
  });

  it("POST passes criteriaCoverage to the service and 400s on an unknown value", async () => {
    const { app, recordCalls } = makeApp();
    const f = PASS.findings[0] as ReviewFindingInput;
    const ok = await post(app, "/prs/pr-a/review-passes", {
      ...PASS,
      findings: [{ ...f, criteriaCoverage: "no_task" }],
    });
    expect(ok.status).toBe(201);
    expect(recordCalls[0]?.input.findings[0]?.criteriaCoverage).toBe("no_task");
    const bad = await post(app, "/prs/pr-a/review-passes", {
      ...PASS,
      findings: [{ ...f, criteriaCoverage: "maybe" }],
    });
    expect(bad.status).toBe(400);
    expect(recordCalls).toHaveLength(1);
  });

  it("POST 400 on a bad severity, category or confidence", async () => {
    const { app, recordCalls } = makeApp();
    const f = PASS.findings[0] as ReviewFindingInput;
    for (const bad of [
      { severity: "blocker" },
      { category: "" },
      { category: "x".repeat(101) },
      { confidence: 101 },
      { confidence: -1 },
      { confidence: 1.5 },
    ]) {
      const res = await post(app, "/prs/pr-a/review-passes", {
        ...PASS,
        findings: [{ ...f, ...bad }],
      });
      expect(res.status).toBe(400);
    }
    expect(recordCalls).toEqual([]);
  });

  it("POST 400 on an out-of-bounds value; service not called", async () => {
    const { app, recordCalls } = makeApp();
    const f = PASS.findings[0] as ReviewFindingInput;
    for (const bad of [
      { ...PASS, privateScanDurationMs: -5 },
      { ...PASS, siblingMode: "" },
      { ...PASS, siblingsOffered: [""] },
      { ...PASS, findings: [{ ...f, advisory: "yes" }] },
    ]) {
      expect((await post(app, "/prs/pr-a/review-passes", bad)).status).toBe(
        400,
      );
    }
    expect(recordCalls).toEqual([]);
  });

  it("GET returns the pass fields, and null or empty when absent", async () => {
    const { app, setStored } = makeApp();
    const base = {
      pluginVersion: null,
      stampModel: null,
      prRecordId: "pr-a",
      commitSha: "sha-1",
      reviewCycle: null,
      verdict: "COMMENT",
      totalFindings: 0,
      githubReviewId: null,
      createdAt: new Date("2026-12-12T12:00:00.000Z"),
      outcomes: [],
      findings: [],
    };
    setStored([
      {
        ...base,
        passKey: "commit:sha-1",
        siblingMode: "available",
        siblingsOffered: ["org/sibling"],
        privateScanStatus: "clean",
        privateScanReason: "no private names found",
        privateScanMs: 1200,
      },
      { ...base, passKey: "commit:sha-0", ...NO_SIBLING_USAGE },
    ]);
    const res = await get(app, "/prs/pr-a/review-passes");
    expect(res.status).toBe(200);
    const { passes } = (await res.json()) as {
      passes: Array<Record<string, unknown>>;
    };
    expect(passes[0]).toMatchObject({
      siblingMode: "available",
      siblingsOffered: ["org/sibling"],
      privateScanStatus: "clean",
      privateScanReason: "no private names found",
      privateScanMs: 1200,
    });
    expect(passes[1]).toMatchObject({
      siblingMode: null,
      siblingsOffered: [],
      privateScanStatus: null,
      privateScanReason: null,
      privateScanMs: null,
    });
  });
});

describe("GET /prs/:id/review-passes", () => {
  it("returns originalText (or null) on each finding", async () => {
    const { app, setStored } = makeApp();
    setStored([
      {
        prRecordId: "pr-a",
        passKey: "commit:sha-1",
        commitSha: "sha-1",
        reviewCycle: null,
        verdict: "COMMENT",
        totalFindings: 2,
        githubReviewId: null,
        ...NO_SIBLING_USAGE,
        createdAt: new Date("2026-12-12T12:00:00.000Z"),
        outcomes: [],
        findings: [
          { position: 0, title: "a", originalText: "private code" },
          { position: 1, title: "b", originalText: null },
        ] as unknown as ReviewPass["findings"],
      },
    ]);
    const res = await get(app, "/prs/pr-a/review-passes");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      passes: Array<{ findings: Array<{ originalText: string | null }> }>;
    };
    expect(body.passes[0]?.findings.map((f) => f.originalText)).toEqual([
      "private code",
      null,
    ]);
  });

  it("returns { passes } and passes the filters through", async () => {
    const { app, listCalls } = makeApp();
    const res = await get(
      app,
      "/prs/pr-a/review-passes?commitSha=sha-2&reviewCycle=3",
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ passes: [] });
    expect(listCalls).toEqual([
      { id: "pr-a", filter: { commitSha: "sha-2", reviewCycle: 3 } },
    ]);
  });

  it("400 on a non-integer reviewCycle", async () => {
    const { app, listCalls } = makeApp();
    const res = await get(app, "/prs/pr-a/review-passes?reviewCycle=x");
    expect(res.status).toBe(400);
    expect(listCalls).toHaveLength(0);
  });

  it("404 on an unknown PR and on another account's PR", async () => {
    const { app } = makeApp();
    expect((await get(app, "/prs/nope/review-passes")).status).toBe(404);
    expect(
      (await get(app, "/prs/pr-b/review-passes", AGENT_TOKEN)).status,
    ).toBe(404);
  });
});

describe("PUT /prs/:id/review-passes/:passKey/github-review-id (quality-recording-6.1)", () => {
  const PATH = "/prs/pr-a/review-passes/commit%3Asha-1/github-review-id";

  function put(app: App, path: string, body: unknown, token = ADMIN_TOKEN) {
    return app.request(path, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  it("200 returns the pass with the id; the decoded pass key reaches the service", async () => {
    const { app, setCalls } = makeApp();
    await post(app, "/prs/pr-a/review-passes", PASS);
    const res = await put(app, PATH, { githubReviewId: "9001" });
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { githubReviewId: string }).githubReviewId,
    ).toBe("9001");
    expect(setCalls).toEqual([
      { id: "pr-a", passKey: "commit:sha-1", githubReviewId: "9001" },
    ]);
  });

  it("re-sending, or sending a different id, keeps the stored id", async () => {
    const { app } = makeApp();
    await post(app, "/prs/pr-a/review-passes", PASS);
    await put(app, PATH, { githubReviewId: "9001" });
    for (const id of ["9001", "9002"]) {
      const res = await put(app, PATH, { githubReviewId: id });
      expect(res.status).toBe(200);
      expect(
        ((await res.json()) as { githubReviewId: string }).githubReviewId,
      ).toBe("9001");
    }
  });

  it("404 for a pass that does not exist", async () => {
    const { app } = makeApp();
    const res = await put(app, PATH, { githubReviewId: "9001" });
    expect(res.status).toBe(404);
  });

  it("404 for an unknown PR and for an agent token of another account; service not called", async () => {
    const { app, setCalls } = makeApp();
    expect(
      (
        await put(
          app,
          "/prs/nope/review-passes/commit%3Asha-1/github-review-id",
          {
            githubReviewId: "1",
          },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await put(
          app,
          "/prs/pr-b/review-passes/commit%3Asha-1/github-review-id",
          { githubReviewId: "1" },
          AGENT_TOKEN,
        )
      ).status,
    ).toBe(404);
    expect(setCalls).toEqual([]);
  });

  it("400 on a missing id, an empty id or extra fields; service not called", async () => {
    const { app, setCalls } = makeApp();
    for (const body of [
      {},
      { githubReviewId: "" },
      { githubReviewId: "1", verdict: "APPROVE" },
    ]) {
      expect((await put(app, PATH, body)).status).toBe(400);
    }
    expect(setCalls).toEqual([]);
  });
});
