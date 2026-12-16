import { describe, expect, test } from "bun:test";
import {
  decide,
  deferralArtifactName,
  findDeferringTask,
  isMajorVersion,
  isSafeTaskId,
  LookupError,
  type TaskRef,
} from "./platform-bump-defer.ts";

const REPO = "app-vitals/shipwright";
const BRANCH = "chore/platform-release";
const t = (over: Partial<TaskRef> & { id: string }): TaskRef => ({
  status: "in_progress",
  repo: REPO,
  branch: BRANCH,
  ...over,
});

describe("findDeferringTask", () => {
  test.each(["pending", "in_progress", "pr_open"])("%s defers", (status) => {
    expect(
      findDeferringTask([t({ id: "A-1", status })], REPO, BRANCH)?.id,
    ).toBe("A-1");
  });
  test("pending with an empty blockedBy (ready) defers", () => {
    expect(
      findDeferringTask(
        [t({ id: "A-1", status: "pending", blockedBy: [] })],
        REPO,
        BRANCH,
      )?.id,
    ).toBe("A-1");
  });
  test("pending with unmet dependencies does not defer", () => {
    expect(
      findDeferringTask(
        [
          t({
            id: "A-1",
            status: "pending",
            blockedBy: [{ type: "dependency", id: "X", status: "pending" }],
          }),
        ],
        REPO,
        BRANCH,
      ),
    ).toBeNull();
  });
  test("a major defers behind a pending task with unmet dependencies", () => {
    const blocked = t({
      id: "A-1",
      status: "pending",
      blockedBy: [{ type: "dependency", id: "X", status: "pending" }],
    });
    expect(findDeferringTask([blocked], REPO, BRANCH, true)?.id).toBe("A-1");
  });
  test("a major with no task on the branch does not defer", () => {
    expect(findDeferringTask([], REPO, BRANCH, true)).toBeNull();
    expect(
      findDeferringTask(
        [t({ id: "A-1", branch: "other" })],
        REPO,
        BRANCH,
        true,
      ),
    ).toBeNull();
  });
  test("in_progress and pr_open defer even when blockedBy is non-empty", () => {
    for (const status of ["in_progress", "pr_open"]) {
      expect(
        findDeferringTask(
          [t({ id: "A-1", status, blockedBy: [{ type: "hitl" }] })],
          REPO,
          BRANCH,
        )?.id,
      ).toBe("A-1");
    }
  });
  test("a blocked pending task is skipped in favour of a later live one", () => {
    expect(
      findDeferringTask(
        [
          t({ id: "A-1", status: "pending", blockedBy: [{ type: "hitl" }] }),
          t({ id: "A-2", status: "in_progress" }),
        ],
        REPO,
        BRANCH,
      )?.id,
    ).toBe("A-2");
  });
  test.each(["merged", "done", "deployed", "blocked", "cancelled"])(
    "%s does not defer",
    (status) => {
      expect(
        findDeferringTask([t({ id: "A-1", status })], REPO, BRANCH),
      ).toBeNull();
    },
  );
  test("other branch or repo does not defer", () => {
    expect(
      findDeferringTask(
        [t({ id: "A", branch: "feat/x" }), t({ id: "B", repo: "o/other" })],
        REPO,
        BRANCH,
      ),
    ).toBeNull();
  });
  test("empty list", () => {
    expect(findDeferringTask([], REPO, BRANCH)).toBeNull();
  });
});

test("artifact name matches the conductor's prefix", () => {
  expect(deferralArtifactName("X-5.5")).toBe("bump-deferred-X-5.5");
});

test("isSafeTaskId", () => {
  expect(isSafeTaskId("release-conductor-reliability-5.5")).toBe(true);
  expect(isSafeTaskId("a/b")).toBe(false);
  expect(isSafeTaskId("a b")).toBe(false);
  expect(isSafeTaskId("")).toBe(false);
});

const ENV = { TASK_STORE_URL: "https://ts.example", TASK_STORE_TOKEN: "tok" };

function fakeFetch(byStatus: Record<string, unknown>, calls: URL[] = []) {
  return (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url);
    expect(
      (init?.headers as Record<string, string> | undefined)?.Authorization,
    ).toBe("Bearer tok");
    const body = byStatus[url.searchParams.get("status") ?? ""];
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body ?? { tasks: [] }), { status: 200 });
  }) as unknown as typeof fetch;
}

describe("decide", () => {
  test("open task on the bump branch defers, no failure", async () => {
    const calls: URL[] = [];
    const r = await decide(
      fakeFetch(
        { pr_open: { tasks: [t({ id: "T-9", status: "pr_open" })] } },
        calls,
      ),
      ENV,
      REPO,
      BRANCH,
    );
    expect(r).toEqual({ deferred: true, taskId: "T-9" });
    expect(calls.every((u) => u.searchParams.get("branch") === BRANCH)).toBe(
      true,
    );
  });
  test("no open task: bump proceeds (a merged task no longer defers)", async () => {
    const r = await decide(
      fakeFetch({ merged: { tasks: [t({ id: "T-9", status: "merged" })] } }),
      ENV,
      REPO,
      BRANCH,
    );
    expect(r).toEqual({ deferred: false });
  });
  test("requests blockedBy and ignores a blocked pending task", async () => {
    const calls: URL[] = [];
    const r = await decide(
      fakeFetch(
        {
          pending: {
            tasks: [
              t({
                id: "T-1",
                status: "pending",
                blockedBy: [{ type: "dependency", id: "X", status: "pending" }],
              }),
            ],
          },
        },
        calls,
      ),
      ENV,
      REPO,
      BRANCH,
    );
    expect(r).toEqual({ deferred: false });
    expect(calls[0]?.searchParams.get("fields")).toContain("blockedBy");
  });
  test("a major defers behind a blocked pending task; a minor does not", async () => {
    const blocked = t({
      id: "T-1",
      status: "pending",
      blockedBy: [{ type: "dependency", id: "X", status: "pending" }],
    });
    const stub = () => fakeFetch({ pending: { tasks: [blocked] } });
    expect(await decide(stub(), ENV, REPO, BRANCH, "2.0.0")).toEqual({
      deferred: true,
      taskId: "T-1",
    });
    expect(await decide(stub(), ENV, REPO, BRANCH, "2.1.0")).toEqual({
      deferred: false,
    });
    expect(await decide(stub(), ENV, REPO, BRANCH, "2.0.1")).toEqual({
      deferred: false,
    });
  });
  test("a major with no task bumps", async () => {
    expect(await decide(fakeFetch({}), ENV, REPO, BRANCH, "3.0.0")).toEqual({
      deferred: false,
    });
  });
  test("a major still fails closed when the lookup fails", async () => {
    await expect(
      decide(
        fakeFetch({ pending: { status: 500 } }),
        ENV,
        REPO,
        BRANCH,
        "3.0.0",
      ),
    ).rejects.toBeInstanceOf(LookupError);
  });
  test("HTTP error fails closed", async () => {
    await expect(
      decide(
        fakeFetch({ pending: new Response("no", { status: 500 }) }),
        ENV,
        REPO,
        BRANCH,
      ),
    ).rejects.toThrow(/HTTP 500/);
  });
  test("network error fails closed", async () => {
    const boom = (async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    await expect(decide(boom, ENV, REPO, BRANCH)).rejects.toThrow(/ECONNRESET/);
  });
  test("malformed body fails closed", async () => {
    await expect(
      decide(fakeFetch({ pending: { nope: 1 } }), ENV, REPO, BRANCH),
    ).rejects.toThrow(/unexpected response shape/);
  });
  test("missing credentials fail closed", async () => {
    await expect(
      decide(fakeFetch({}), {}, REPO, BRANCH),
    ).rejects.toBeInstanceOf(LookupError);
  });
  test("unsafe task id fails closed", async () => {
    await expect(
      decide(
        fakeFetch({
          pending: { tasks: [t({ id: "a/b", status: "pending" })] },
        }),
        ENV,
        REPO,
        BRANCH,
      ),
    ).rejects.toThrow(/unusable task id/);
  });
});

describe("decide account scope", () => {
  test("TASK_STORE_ACCOUNT_ID is sent as ?accountId= on every lookup", async () => {
    const calls: URL[] = [];
    await decide(
      fakeFetch({}, calls),
      { ...ENV, TASK_STORE_ACCOUNT_ID: " acct-1 " },
      REPO,
      BRANCH,
    );
    expect(calls.length).toBe(3);
    for (const u of calls)
      expect(u.searchParams.get("accountId")).toBe("acct-1");
  });

  test("unset reads every account (no accountId param)", async () => {
    const calls: URL[] = [];
    await decide(fakeFetch({}, calls), ENV, REPO, BRANCH);
    for (const u of calls) expect(u.searchParams.has("accountId")).toBe(false);
  });
});

test("isMajorVersion is true only for X.0.0", () => {
  expect(isMajorVersion("2.0.0")).toBe(true);
  expect(isMajorVersion("2.1.0")).toBe(false);
  expect(isMajorVersion("2.0.1")).toBe(false);
  expect(isMajorVersion("garbage")).toBe(false);
  expect(isMajorVersion(undefined)).toBe(false);
});
