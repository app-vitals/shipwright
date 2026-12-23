/**
 * task-store/src/admin-write-account.smoke.test.ts
 *
 * multi-account-3.2 route contracts for admin-token creates (in-process
 * `app.request()`, fake services and a fake account lookup):
 * POST /tasks, POST /tasks/bulk, POST /documents and POST
 * /sessions/{slug}/plan stamp the chosen account, answer 422 with
 * `{ error, reason, accountIds, repos }` when the caller must choose, and 503
 * when the lookup fails — and without a lookup configured answer 422 asking
 * for `accountId` (account-consistency-7.1), never the default account.
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import type {
  AccountLookup,
  AccountRepoLookupResult,
} from "./account-lookup.ts";
import { resolveAccountLookupFromEnv } from "./account-lookup.ts";
import { resolveCreateAccount, resolveWriteAccount } from "./account-scope.ts";
import { createTaskStoreApp } from "./app.ts";
import type { DocumentServiceLike } from "./document-service.ts";
import type { Task } from "./index.ts";
import {
  requestRepos,
  type SessionPlanInput,
  type SessionPlanOptions,
  type SessionPlanServiceLike,
} from "./session-plan-service.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskCreateOptions, TaskServiceLike } from "./task-service.ts";
import { stampAndScopeAll } from "./test-principal.ts";
import type { TokenServiceLike } from "./token-service.ts";

const TOKEN = "admin-token";

const tokenService: TokenServiceLike = {
  async create() {
    throw new Error("unused");
  },
  async validate(raw: string) {
    return raw === TOKEN ? { id: "tok-1", agentId: null } : null;
  },
  async revoke() {
    return null;
  },
  async list() {
    return [];
  },
  async update() {
    return null;
  },
};

const ACCOUNTS: Record<string, string[]> = {
  "org/repo-a": ["acme-a"],
  "org/repo-b": ["acme-b"],
};

const lookup: AccountLookup = async (repos) =>
  ({
    repos: repos.map((repo) => ({ repo, accountIds: ACCOUNTS[repo] ?? [] })),
    singleAccount: false,
    singleAccountId: null,
  }) satisfies AccountRepoLookupResult;

const failing: AccountLookup = async () => {
  throw new Error("down");
};

function makeApp(accountLookup: AccountLookup | undefined) {
  const captured: {
    created: Record<string, unknown>[];
    bulk: Record<string, unknown>[];
    docAccounts: string[];
    plans: SessionPlanInput[];
  } = { created: [], bulk: [], docAccounts: [], plans: [] };
  const taskService = {
    async create(
      principal: Principal,
      input: Record<string, unknown>,
      options?: TaskCreateOptions,
    ) {
      const [data] = await stampAndScopeAll(principal, [input], options);
      captured.created.push(data);
      return { id: "T-1", ...data } as unknown as Task;
    },
    async bulk(
      principal: Principal,
      input: Record<string, unknown>[],
      _tx?: unknown,
      options?: TaskCreateOptions,
    ) {
      const tasks = await stampAndScopeAll(principal, input, options);
      captured.bulk.push(...tasks);
      return { inserted: tasks.length, updated: 0, skipped: [] };
    },
  } as unknown as TaskServiceLike;
  const documentService = {
    // Mirrors DocumentService.create: resolve the account, then register.
    async create(
      input: { repo: string; repos?: string[] },
      scope: Principal,
      options?: { accountLookup?: AccountLookup },
    ) {
      const accountId = input.repo
        ? await resolveCreateAccount(
            scope.accountId,
            undefined,
            [input.repo, ...(input.repos ?? [])],
            options?.accountLookup,
          )
        : resolveWriteAccount(scope);
      captured.docAccounts.push(accountId);
      return { id: "doc-1", accountId };
    },
  } as unknown as DocumentServiceLike;
  const sessionPlanService: SessionPlanServiceLike = {
    async plan(
      input: SessionPlanInput,
      principal: Principal,
      options?: SessionPlanOptions,
    ) {
      // Mirrors SessionPlanService: the service resolves the account.
      const accountId = await resolveCreateAccount(
        principal.accountId,
        options?.accountId,
        requestRepos(input.plan, input.tasks),
        options?.accountLookup,
      );
      captured.plans.push({ ...input, accountId });
      return { session: input.session } as never;
    },
  };
  const app = createTaskStoreApp({
    taskService,
    tokenService,
    sessionService: {} as SessionServiceLike,
    documentService,
    sessionPlanService,
    accountLookup,
  });
  return { app, captured };
}

const post = (
  app: ReturnType<typeof makeApp>["app"],
  path: string,
  body: unknown,
) =>
  app.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

const task = (id: string, repo: string | null) => ({
  id,
  title: id,
  status: "pending",
  repo,
});

describe("admin create routes choose an account (multi-account-3.2)", () => {
  it("POST /tasks stamps the one account of its repo", async () => {
    const { app, captured } = makeApp(lookup);
    const res = await post(app, "/tasks", task("T-1", "org/repo-b"));
    expect(res.status).toBe(201);
    expect(captured.created[0]?.accountId).toBe("acme-b");
  });

  it("POST /tasks ignores a body accountId and stamps the repo's account", async () => {
    const { app, captured } = makeApp(lookup);
    const res = await post(app, "/tasks", {
      ...task("T-1", "org/repo-b"),
      accountId: "acme-a",
    });
    expect(res.status).toBe(201);
    expect(captured.created[0]?.accountId).toBe("acme-b");
  });

  it("POST /tasks/bulk ignores a body accountId and stamps the repo's account", async () => {
    const { app, captured } = makeApp(lookup);
    const res = await post(app, "/tasks/bulk", [
      { ...task("T-1", "org/repo-b"), accountId: "acme-a" },
    ]);
    expect(res.status).toBe(200);
    expect(captured.bulk[0]?.accountId).toBe("acme-b");
  });

  it("POST /tasks answers 422 with the choices for an unknown repo", async () => {
    const { app, captured } = makeApp(lookup);
    const res = await post(app, "/tasks", task("T-1", "org/repo-z"));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: expect.stringContaining("org/repo-z"),
      reason: "no_account",
      accountIds: [],
      repos: [{ repo: "org/repo-z", accountIds: [] }],
    });
    expect(captured.created).toEqual([]);
  });

  it("POST /tasks still validates the body before asking for an account", async () => {
    const { app } = makeApp(failing);
    const res = await post(app, "/tasks", { status: "pending", repo: null });
    expect(res.status).toBe(400);
  });

  it("POST /tasks/bulk answers 422 naming repos that span accounts", async () => {
    const { app, captured } = makeApp(lookup);
    const res = await post(app, "/tasks/bulk", [
      task("T-1", "org/repo-a"),
      task("T-2", "org/repo-b"),
    ]);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; reason: string };
    expect(body.reason).toBe("multiple_accounts");
    expect(body.error).toContain("org/repo-a");
    expect(body.error).toContain("org/repo-b");
    expect(captured.bulk).toEqual([]);
  });

  it("POST /tasks/bulk honors an explicit ?accountId=", async () => {
    const { app, captured } = makeApp(failing);
    const res = await post(app, "/tasks/bulk?accountId=acme-b", [
      task("T-1", "org/repo-a"),
    ]);
    expect(res.status).toBe(200);
    expect(captured.bulk[0]?.accountId).toBe("acme-b");
  });

  it("POST /documents answers 503 when the lookup fails", async () => {
    const { app, captured } = makeApp(failing);
    const res = await post(app, "/documents", {
      session: "s",
      kind: "spec",
      number: 1,
      repo: "org/repo-a",
      path: "planning/s/SPEC-0001.md",
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { reason: string }).reason).toBe(
      "lookup_failed",
    );
    expect(captured.docAccounts).toEqual([]);
  });

  it("POST /sessions/{slug}/plan passes the chosen account to the planner", async () => {
    const { app, captured } = makeApp(lookup);
    const res = await post(app, "/sessions/s/plan", {
      plan: { repo: "org/repo-a", path: "planning/s/PLAN.md" },
      tasks: [task("S-1.1", "org/repo-a")],
      specs: [],
    });
    expect(res.status).toBe(200);
    expect(captured.plans[0]?.accountId).toBe("acme-a");
    // Stamping tasks with the account is the service's rule
    // (session-plan-service.unit.test.ts), not the route's.
  });

  it("without a lookup configured, admin creates answer 422 naming accountId", async () => {
    const { app, captured } = makeApp(undefined);
    for (const [path, body] of [
      ["/tasks", task("T-1", "org/repo-z")],
      ["/tasks/bulk", [task("T-2", "org/repo-z")]],
      [
        "/documents",
        {
          session: "s",
          kind: "spec",
          number: 1,
          repo: "org/repo-a",
          path: "planning/s/SPEC-0001.md",
        },
      ],
      [
        "/sessions/s/plan",
        {
          plan: { repo: "org/repo-a", path: "planning/s/PLAN.md" },
          tasks: [task("S-1.1", "org/repo-a")],
          specs: [],
        },
      ],
    ] as const) {
      const res = await post(app, path, body);
      expect(res.status).toBe(422);
      const json = (await res.json()) as { error: string; reason: string };
      expect(json.error).toContain("accountId");
      expect(json.reason).toBe("account_required");
    }
    expect(captured.created).toEqual([]);
    expect(captured.bulk).toEqual([]);
    expect(captured.docAccounts).toEqual([]);
    expect(captured.plans).toEqual([]);
  });

  it("without a lookup configured, an explicit ?accountId= still writes", async () => {
    const { app, captured } = makeApp(undefined);
    const res = await post(app, "/tasks?accountId=acme-a", task("T-1", null));
    expect(res.status).toBe(201);
    expect(captured.created[0]?.accountId).toBe("acme-a");
  });
});

describe("standalone account config (account-consistency-5.3)", () => {
  it("admin creates use SHIPWRIGHT_TASK_STORE_ACCOUNT_ID when no admin lookup is set", async () => {
    const { lookup: standalone } = resolveAccountLookupFromEnv(
      { SHIPWRIGHT_TASK_STORE_ACCOUNT_ID: "acme-solo" },
      () => {},
    );
    const { app, captured } = makeApp(standalone);
    const res = await post(app, "/tasks", task("T-1", null));
    expect(res.status).toBe(201);
    expect(captured.created[0]?.accountId).toBe("acme-solo");
    const bulk = await post(app, "/tasks/bulk", [task("T-2", "org/x")]);
    expect(bulk.status).toBe(200);
    expect(captured.bulk[0]?.accountId).toBe("acme-solo");
  });

  it("an explicit ?accountId= still wins", async () => {
    const { lookup: standalone } = resolveAccountLookupFromEnv(
      { SHIPWRIGHT_TASK_STORE_ACCOUNT_ID: "acme-solo" },
      () => {},
    );
    const { app, captured } = makeApp(standalone);
    await post(app, "/tasks?accountId=other", task("T-1", null));
    expect(captured.created[0]?.accountId).toBe("other");
  });
});
