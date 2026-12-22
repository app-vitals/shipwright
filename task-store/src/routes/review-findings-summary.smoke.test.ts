/**
 * task-store/src/routes/review-findings-summary.smoke.test.ts
 *
 * Smoke tests for GET /review-findings/summary via in-process app.request().
 * A recording stub stands in for the service to check query parsing, 400s and
 * scope pinning; one test wires the REAL service to a fake $queryRaw to check
 * that every request value reaches SQL as a bound parameter.
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "../access-policy.ts";
import { createTaskStoreApp } from "../app.ts";
import type { ScopeResolver } from "../auth.ts";
import {
  NOT_RECORDED,
  type ReviewFindingSummaryFilter,
  ReviewFindingSummaryService,
  type ReviewFindingSummaryServiceLike,
} from "../review-finding-summary-service.ts";
import type { SessionServiceLike } from "../session-service.ts";
import type { TaskServiceLike } from "../task-service.ts";
import type { TokenServiceLike } from "../token-service.ts";

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";

const unimplemented = () =>
  new Proxy(
    {},
    {
      get: () => async () => {
        throw new Error("not implemented");
      },
    },
  );

function fakeTokenService(): TokenServiceLike {
  return {
    ...(unimplemented() as TokenServiceLike),
    async validate(raw: string) {
      if (raw === AGENT_TOKEN) return { id: "tok-2", agentId: "agent-1" };
      return raw === ADMIN_TOKEN ? { id: "tok-1", agentId: null } : null;
    },
  };
}

const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const agent = { Authorization: `Bearer ${AGENT_TOKEN}` };

type Call = {
  scope: Principal;
  filter: ReviewFindingSummaryFilter;
};

function makeApp(
  service: ReviewFindingSummaryServiceLike,
  scopeResolver?: ScopeResolver,
) {
  return createTaskStoreApp({
    taskService: unimplemented() as TaskServiceLike,
    tokenService: fakeTokenService(),
    sessionService: unimplemented() as SessionServiceLike,
    reviewFindingSummaryService: service,
    scopeResolver,
  });
}

function recording() {
  const calls: Call[] = [];
  const service: ReviewFindingSummaryServiceLike = {
    async summary(scope, filter) {
      calls.push({ scope, filter });
      return {
        groupBy: filter.groupBy,
        bucket: filter.bucket ?? null,
        groups: [
          {
            key: { severity: NOT_RECORDED },
            bucket: "2026-12-07",
            count: 2,
          },
        ],
        total: 2,
      };
    },
  };
  return { calls, service };
}

describe("GET /review-findings/summary", () => {
  it("returns the grouped shape and parses comma and repeated groupBy", async () => {
    const { calls, service } = recording();
    const app = makeApp(service);
    const res = await app.request(
      "/review-findings/summary?accountId=acct-1&groupBy=severity,category&groupBy=reviewer&bucket=week&repo=org/a&from=2026-12-07T00:00:00.000Z&to=2026-12-14T00:00:00.000Z",
      { headers: admin },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      groups: { key: Record<string, string>; bucket: string; count: number }[];
      total: number;
      bucket: string;
    };
    expect(body.total).toBe(2);
    expect(body.bucket).toBe("week");
    expect(body.groups[0]).toEqual({
      key: { severity: "not recorded" },
      bucket: "2026-12-07",
      count: 2,
    });
    expect(calls[0]?.filter).toMatchObject({
      groupBy: ["severity", "category", "reviewer"],
      bucket: "week",
      repo: "org/a",
      from: "2026-12-07T00:00:00.000Z",
      to: "2026-12-14T00:00:00.000Z",
    });
    expect(calls[0]?.scope).toMatchObject({
      accountId: "acct-1",
      repos: null,
    });
  });

  it("400s on an unknown groupBy, bad bucket, or neither", async () => {
    const app = makeApp(
      new ReviewFindingSummaryService(
        {} as ConstructorParameters<typeof ReviewFindingSummaryService>[0],
      ),
    );
    for (const q of [
      "groupBy=nope",
      "groupBy=severity,nope",
      // The list route's `outcome` is not a summary dimension (see `verification`).
      "groupBy=outcome",
      "groupBy=severity&bucket=month",
      "repo=org/a",
      "groupBy=severity&from=garbage",
      "groupBy=severity&to=garbage",
    ]) {
      const res = await app.request(`/review-findings/summary?${q}`, {
        headers: admin,
      });
      expect(res.status).toBe(400);
    }
  });

  it("accepts the verification dimension", async () => {
    const { calls, service } = recording();
    const app = makeApp(service);
    const res = await app.request(
      "/review-findings/summary?groupBy=verification",
      { headers: admin },
    );
    expect(res.status).toBe(200);
    expect(calls[0]?.filter.groupBy).toEqual(["verification"]);
  });

  it("pins agent tokens to their own account and repos", async () => {
    const { calls, service } = recording();
    const app = makeApp(service, async () => ({
      repos: ["org/a"],
      accountId: "acct-1",
    }));
    const res = await app.request(
      "/review-findings/summary?groupBy=severity&accountId=acct-2",
      { headers: agent },
    );
    expect(res.status).toBe(200);
    expect(calls[0]?.scope).toMatchObject({
      accountId: "acct-1",
      repos: ["org/a"],
    });
  });

  it("binds every request value as a SQL parameter", async () => {
    const seen: { sql: string; values: unknown[] }[] = [];
    const prisma = {
      async $queryRaw(q: { sql: string; values: unknown[] }) {
        seen.push({ sql: q.sql, values: q.values });
        return q.sql.includes("GROUP BY")
          ? [{ d0: "important", count: 3n }]
          : [{ total: 3n }];
      },
    } as unknown as ConstructorParameters<
      typeof ReviewFindingSummaryService
    >[0];
    const evil = 'org/a\'; DROP TABLE "ReviewFinding"; --';
    const app = makeApp(new ReviewFindingSummaryService(prisma));
    const res = await app.request(
      `/review-findings/summary?accountId=acct-1&groupBy=severity&repo=${encodeURIComponent(evil)}`,
      { headers: admin },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      groups: { key: Record<string, string>; count: number }[];
      total: number;
    };
    expect(body.groups).toEqual([{ key: { severity: "important" }, count: 3 }]);
    expect(body.total).toBe(3);
    for (const q of seen) {
      expect(q.sql).not.toContain("DROP TABLE");
      expect(q.values).toContain(evil);
      expect(q.values).toContain("acct-1");
    }
  });

  it("requires auth", async () => {
    const res = await makeApp(recording().service).request(
      "/review-findings/summary?groupBy=severity",
    );
    expect(res.status).toBe(401);
  });
});
