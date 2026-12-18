import { describe, expect, test } from "bun:test";
import {
  buildGateRetryPrompt,
  createGateGithubClient,
  createGateReaction,
  type GateGithubClient,
  type GateGithubReview,
} from "./dispatch-gate-reaction.ts";

function fakeGithub(reviews: GateGithubReview[]) {
  const calls: string[] = [];
  const client: GateGithubClient = {
    async getCurrentLogin() {
      return "doc-bot";
    },
    async listReviews() {
      return reviews;
    },
    async dismissReview(_r, _n, id, message) {
      calls.push(`dismiss:${id}:${message}`);
    },
    async commentOnPr(_r, _n, body) {
      calls.push(`comment:${body}`);
    },
  };
  return { client, calls };
}

const record = (over = {}) => ({
  repo: "acme/x",
  prNumber: 7,
  gateMissCount: 1,
  blocked: false,
  ...over,
});
const miss = (over = {}) => ({
  phase: "review" as const,
  recordId: "pr-1",
  missing: ["acme:security-reviewer"],
  record: record(),
  ...over,
});

describe("buildGateRetryPrompt", () => {
  test("names the spec compliance check", () => {
    const p = buildGateRetryPrompt(["shipwright:spec-compliance-reviewer"]);
    expect(p).toContain("spec compliance check");
  });
  test("names the docs refresh", () => {
    expect(buildGateRetryPrompt(["shipwright:docs-refresher"])).toContain(
      "docs refresh",
    );
  });
  test("names a missing implementation dispatch", () => {
    expect(buildGateRetryPrompt(["general-purpose"])).toContain(
      "implementation dispatch (subagent general-purpose)",
    );
  });
});

describe("buildGateRetryPrompt stated reasons", () => {
  test("asks for one [missed-step:<id>] line per named step", () => {
    const p = buildGateRetryPrompt([
      "shipwright:spec-compliance-reviewer",
      "shipwright:docs-refresher",
    ]);
    expect(p).toContain(
      "[missed-step:shipwright:spec-compliance-reviewer] <short reason>",
    );
    expect(p).toContain(
      "[missed-step:shipwright:docs-refresher] <short reason>",
    );
    expect(p).toContain("never blocks");
  });
});

describe("createGateReaction", () => {
  test("dismisses an approval, naming the missing reviewers", async () => {
    const gh = fakeGithub([
      { id: 1, state: "COMMENTED", login: "doc-bot", submittedAt: "1" },
      { id: 2, state: "APPROVED", login: "doc-bot", submittedAt: "2" },
      { id: 3, state: "APPROVED", login: "someone", submittedAt: "3" },
    ]);
    await createGateReaction({ github: gh.client }).react(miss());
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0]).toStartWith("dismiss:2:");
    expect(gh.calls[0]).toContain("acme:security-reviewer");
  });

  test("posts one follow-up comment for a comment-type review", async () => {
    const gh = fakeGithub([
      { id: 1, state: "COMMENTED", login: "doc-bot", submittedAt: "1" },
    ]);
    await createGateReaction({ github: gh.client }).react(miss());
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0]).toStartWith("comment:");
    expect(gh.calls[0]).toContain("re-review is queued");
  });

  test("second miss (blocked) does nothing", async () => {
    const gh = fakeGithub([
      { id: 2, state: "APPROVED", login: "doc-bot", submittedAt: "2" },
    ]);
    const r = createGateReaction({ github: gh.client });
    await r.react(
      miss({ record: record({ gateMissCount: 2, blocked: true }) }),
    );
    await r.react({
      phase: "dev-task",
      recordId: "t1",
      missing: ["shipwright:docs-refresher"],
      record: record({ gateMissCount: 2, blocked: true }),
    });
    expect(gh.calls).toEqual([]);
    expect(r.takeRetryPrompt("t1")).toBeUndefined();
  });

  test("first miss acts on the derived count even when the PR is gate-blocked", async () => {
    // A first dev-task miss now blocks the PR with a `gate:` reason; the
    // route's derived gateMissCount (1) is what marks it as the first miss.
    const r = createGateReaction({});
    await r.react({
      phase: "dev-task",
      recordId: "t2",
      missing: ["shipwright:docs-refresher"],
      record: record({
        blocked: true,
        blockedReason: "gate: dev-task missing shipwright:docs-refresher",
      }),
    });
    expect(r.takeRetryPrompt("t2")).toContain("docs refresh");
  });

  test("dev-task first miss on a task record (no blocked field) queues a retry", async () => {
    const r = createGateReaction({});
    await r.react({
      phase: "dev-task",
      recordId: "t3",
      missing: ["shipwright:spec-compliance-reviewer"],
      record: { repo: "acme/x", prNumber: 7, gateMissCount: 1 },
    });
    expect(r.takeRetryPrompt("t3")).toContain("spec compliance check");
  });

  test("no derived count (e.g. a report-mode response) does nothing", async () => {
    const gh = fakeGithub([
      { id: 2, state: "APPROVED", login: "doc-bot", submittedAt: "2" },
    ]);
    const r = createGateReaction({ github: gh.client });
    await r.react(miss({ record: { repo: "acme/x", prNumber: 7 } }));
    expect(gh.calls).toEqual([]);
  });

  test("dev-task first miss queues a one-shot retry prompt", async () => {
    const r = createGateReaction({});
    await r.react({
      phase: "dev-task",
      recordId: "t1",
      missing: ["shipwright:spec-compliance-reviewer"],
      record: record(),
    });
    expect(r.takeRetryPrompt("t1")).toContain("spec compliance check");
    expect(r.takeRetryPrompt("t1")).toBeUndefined();
  });

  test("github failure is swallowed", async () => {
    const client: GateGithubClient = {
      async getCurrentLogin() {
        throw new Error("503");
      },
      async listReviews() {
        return [];
      },
      async dismissReview() {},
      async commentOnPr() {},
    };
    await createGateReaction({ github: client }).react(miss());
  });
});

describe("createGateGithubClient", () => {
  function recordingGh(opts: {
    reviews?: unknown[];
    viewer?: string;
    runError?: Error;
  }) {
    const calls: { fn: string; args: string[]; owner: string }[] = [];
    const client = createGateGithubClient({
      async ghJson<T>(args: string[], owner: string) {
        calls.push({ fn: "ghJson", args, owner });
        return (opts.reviews ?? []) as T;
      },
      async ghRun(args, owner) {
        calls.push({ fn: "ghRun", args, owner });
        if (opts.runError) throw opts.runError;
      },
      async getCurrentUser(owner) {
        calls.push({ fn: "getCurrentUser", args: [], owner });
        return opts.viewer ?? "doc-bot";
      },
    });
    return { client, calls };
  }

  test("getCurrentLogin routes through the repo owner", async () => {
    const gh = recordingGh({ viewer: "app/doc" });
    expect(await gh.client.getCurrentLogin("acme/x")).toBe("app/doc");
    expect(gh.calls).toEqual([
      { fn: "getCurrentUser", args: [], owner: "acme" },
    ]);
  });

  test("listReviews maps user.login/submitted_at and normalizes bot logins", async () => {
    const gh = recordingGh({
      reviews: [
        {
          id: 1,
          state: "APPROVED",
          user: { login: "doc[bot]" },
          submitted_at: "2026-01-01T00:00:00Z",
        },
        { id: 2, state: "COMMENTED", user: { login: "someone" } },
        { id: 3, state: "COMMENTED", user: null },
      ],
    });
    expect(await gh.client.listReviews("acme/x", 7)).toEqual([
      {
        id: 1,
        state: "APPROVED",
        login: "app/doc",
        submittedAt: "2026-01-01T00:00:00Z",
      },
      { id: 2, state: "COMMENTED", login: "someone", submittedAt: null },
      { id: 3, state: "COMMENTED", login: null, submittedAt: null },
    ]);
    expect(gh.calls).toEqual([
      {
        fn: "ghJson",
        args: ["api", "repos/acme/x/pulls/7/reviews?per_page=100"],
        owner: "acme",
      },
    ]);
  });

  test("dismissReview PUTs the dismissal with a message field", async () => {
    const gh = recordingGh({});
    await gh.client.dismissReview("acme/x", 7, 42, "why");
    expect(gh.calls).toEqual([
      {
        fn: "ghRun",
        args: [
          "api",
          "-X",
          "PUT",
          "repos/acme/x/pulls/7/reviews/42/dismissals",
          "-f",
          "message=why",
        ],
        owner: "acme",
      },
    ]);
  });

  test("commentOnPr POSTs an issue comment with a body field", async () => {
    const gh = recordingGh({});
    await gh.client.commentOnPr("acme/x", 7, "hello");
    expect(gh.calls).toEqual([
      {
        fn: "ghRun",
        args: [
          "api",
          "-X",
          "POST",
          "repos/acme/x/issues/7/comments",
          "-f",
          "body=hello",
        ],
        owner: "acme",
      },
    ]);
  });

  test("a gh failure (e.g. 422) rejects", async () => {
    const gh = recordingGh({
      runError: new Error("gh api failed (exit 1): HTTP 422"),
    });
    await expect(
      (async () => gh.client.dismissReview("acme/x", 7, 42, "why"))(),
    ).rejects.toThrow("422");
  });

  test("reaction matches an App's own approval via the normalized login", async () => {
    const gh = recordingGh({
      viewer: "app/doc",
      reviews: [
        {
          id: 9,
          state: "APPROVED",
          user: { login: "doc[bot]" },
          submitted_at: "1",
        },
      ],
    });
    await createGateReaction({ github: gh.client }).react(miss());
    expect(gh.calls.at(-1)?.args[3]).toBe(
      "repos/acme/x/pulls/7/reviews/9/dismissals",
    );
  });
});
