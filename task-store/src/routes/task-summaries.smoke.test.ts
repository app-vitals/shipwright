/**
 * task-store/src/routes/task-summaries.smoke.test.ts
 *
 * Smoke tests for GET /task-summaries/edited-after-planning via in-process
 * app.request() (metrics-quality-tab 4.1). Wires the REAL service against a
 * small in-memory Prisma double so the response shape and account scoping are
 * checked end to end.
 */

import { describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "../app.ts";
import { EditedAfterPlanningService } from "../edited-after-planning-service.ts";
import type { ScopeResolver } from "../auth.ts";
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

const tokenService = {
  ...(unimplemented() as TokenServiceLike),
  async validate(raw: string) {
    if (raw === AGENT_TOKEN) return { id: "tok-2", agentId: "agent-1" };
    return raw === ADMIN_TOKEN ? { id: "tok-1", agentId: null } : null;
  },
} as TokenServiceLike;

interface Row {
  accountId: string;
  repo: string;
  planDocumentId?: string;
  edits: { field: string; at: string }[];
}

function makeApp(rows: Row[], scopeResolver?: ScopeResolver) {
  const prisma = {
    task: {
      async count({ where }: { where: Record<string, unknown> }) {
        const some = (
          where.events as {
            some: {
              field: { in: string[] };
              at?: { gte?: string; lte?: string };
            };
          }
        ).some;
        return rows.filter(
          (r) =>
            (where.accountId === undefined ||
              r.accountId === where.accountId) &&
            (where.repo === undefined ||
              (typeof where.repo === "string"
                ? r.repo === where.repo
                : (where.repo as { in: string[] }).in.includes(r.repo))) &&
            (where.planDocumentId === undefined ||
              r.planDocumentId === where.planDocumentId) &&
            r.edits.some(
              (e) =>
                some.field.in.includes(e.field) &&
                (!some.at?.gte || e.at >= some.at.gte) &&
                (!some.at?.lte || e.at <= some.at.lte),
            ),
        ).length;
      },
    },
  } as unknown as ConstructorParameters<typeof EditedAfterPlanningService>[0];
  return createTaskStoreApp({
    taskService: unimplemented() as TaskServiceLike,
    tokenService,
    sessionService: unimplemented() as SessionServiceLike,
    editedAfterPlanningService: new EditedAfterPlanningService(prisma),
    scopeResolver,
  });
}

const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const agent = { Authorization: `Bearer ${AGENT_TOKEN}` };
const edit = (field: string, at = "2026-12-02T00:00:00.000Z") => ({
  field,
  at,
});

const rows = (): Row[] => [
  { accountId: "acct-1", repo: "org/a", edits: [edit("description")] },
  { accountId: "acct-1", repo: "org/a", edits: [edit("model"), edit("model")] },
  { accountId: "acct-1", repo: "org/a", edits: [edit("status")] },
  { accountId: "acct-2", repo: "org/b", edits: [edit("description")] },
];

/** Plan-stamped rows, for the planDocumentId filter only. */
const planRows = (): Row[] => [
  {
    accountId: "acct-1",
    repo: "org/a",
    planDocumentId: "plan-1",
    edits: [edit("description")],
  },
  {
    accountId: "acct-1",
    repo: "org/a",
    planDocumentId: "plan-1",
    edits: [edit("model"), edit("model")],
  },
  {
    accountId: "acct-1",
    repo: "org/a",
    planDocumentId: "plan-2",
    edits: [edit("model")],
  },
  { accountId: "acct-1", repo: "org/a", edits: [edit("status")] },
  { accountId: "acct-2", repo: "org/b", edits: [edit("description")] },
];

const PATH = "/task-summaries/edited-after-planning";

describe("GET /task-summaries/edited-after-planning", () => {
  it("returns the count for an account in one request", async () => {
    const res = await makeApp(rows()).request(`${PATH}?accountId=acct-1`, {
      headers: admin,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ editedAfterPlanning: 2 });
  });

  it("never counts another account's tasks", async () => {
    const res = await makeApp(rows()).request(`${PATH}?accountId=acct-2`, {
      headers: admin,
    });
    expect(await res.json()).toEqual({ editedAfterPlanning: 1 });
  });

  it("applies the from/to window to the edit time", async () => {
    const app = makeApp(rows());
    const out = await app.request(
      `${PATH}?accountId=acct-1&from=2026-12-03T00:00:00.000Z`,
      { headers: admin },
    );
    expect(await out.json()).toEqual({ editedAfterPlanning: 0 });
    const inn = await app.request(
      `${PATH}?accountId=acct-1&from=2026-12-01T00:00:00.000Z&to=2026-12-02T00:00:00.000Z`,
      { headers: admin },
    );
    expect(await inn.json()).toEqual({ editedAfterPlanning: 2 });
  });

  it("is 400 on a bad timestamp", async () => {
    const res = await makeApp(rows()).request(`${PATH}?from=nope`, {
      headers: admin,
    });
    expect(res.status).toBe(400);
  });

  it("is 401 without a token and does not collide with GET /tasks/:id", async () => {
    const app = makeApp(rows());
    expect((await app.request(PATH)).status).toBe(401);
    const res = await app.request(PATH, { headers: agent });
    expect(res.status).toBe(200);
  });

  it("hands an agent token its own account and repos to the service", async () => {
    // No resolver: the agent has no account/repos, so ?accountId= is ignored
    // and nothing is counted.
    const none = await makeApp(rows()).request(`${PATH}?accountId=acct-1`, {
      headers: agent,
    });
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual({ editedAfterPlanning: 0 });

    // Resolver grants org/a in acct-1: only those tasks count, even when the
    // client asks for another account.
    const scoped = (): ReturnType<typeof makeApp> =>
      makeApp(rows(), async () => ({ repos: ["org/a"], accountId: "acct-1" }));
    const mine = await scoped().request(`${PATH}?accountId=acct-2`, {
      headers: agent,
    });
    expect(await mine.json()).toEqual({ editedAfterPlanning: 2 });

    // Repos narrow within the account: org/b is outside the agent's scope.
    const other = await scoped().request(`${PATH}?repo=org/b`, {
      headers: agent,
    });
    expect(await other.json()).toEqual({ editedAfterPlanning: 0 });
  });

  it("counts one plan's edited tasks with planDocumentId, in the caller's account", async () => {
    const app = makeApp(planRows());
    const plan1 = await app.request(
      `${PATH}?accountId=acct-1&planDocumentId=plan-1`,
      { headers: admin },
    );
    expect(plan1.status).toBe(200);
    expect(await plan1.json()).toEqual({ editedAfterPlanning: 2 });

    const plan2 = await app.request(
      `${PATH}?accountId=acct-1&planDocumentId=plan-2`,
      { headers: admin },
    );
    expect(await plan2.json()).toEqual({ editedAfterPlanning: 1 });
  });

  it("combines planDocumentId with the window and never crosses accounts", async () => {
    const app = makeApp(planRows());
    const windowed = await app.request(
      `${PATH}?accountId=acct-1&planDocumentId=plan-1&from=2026-12-03T00:00:00.000Z`,
      { headers: admin },
    );
    expect(await windowed.json()).toEqual({ editedAfterPlanning: 0 });

    // plan-1 exists only in acct-1: acct-2 asking for it gets nothing.
    const other = await app.request(
      `${PATH}?accountId=acct-2&planDocumentId=plan-1`,
      { headers: admin },
    );
    expect(await other.json()).toEqual({ editedAfterPlanning: 0 });
  });

  it("returns 0 for an unknown plan and ignores an empty planDocumentId", async () => {
    const app = makeApp(planRows());
    const unknown = await app.request(
      `${PATH}?accountId=acct-1&planDocumentId=nope`,
      { headers: admin },
    );
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({ editedAfterPlanning: 0 });

    const empty = await app.request(
      `${PATH}?accountId=acct-1&planDocumentId=`,
      { headers: admin },
    );
    expect(await empty.json()).toEqual({ editedAfterPlanning: 3 });
  });

  it("keeps an agent's repo scope on a plan-filtered count", async () => {
    const scoped = makeApp(planRows(), async () => ({
      repos: ["org/b"],
      accountId: "acct-1",
    }));
    const res = await scoped.request(`${PATH}?planDocumentId=plan-1`, {
      headers: agent,
    });
    expect(await res.json()).toEqual({ editedAfterPlanning: 0 });
  });
});
