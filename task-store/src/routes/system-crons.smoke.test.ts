import { assertAdminForbidden, type Principal } from "../access-policy.ts";
import { resolveReadAccount, resolveWriteAccount } from "../account-scope.ts";
/**
 * task-store/src/routes/system-crons.smoke.test.ts
 *
 * Smoke tests for the /system-crons routes (SCR-1.1) via in-process
 * app.request(), against a hand-faked SystemCronServiceLike that records its
 * calls. Covers the HTTP contract only — auth (401 / admin-only 403), status
 * codes (201 claimed vs 200 not-claimed), account-scope plumbing, and error
 * propagation. Fire's exactly-once semantics are covered against a real DB in
 * system-cron-service.integration.test.ts.
 */

import { describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "../app.ts";
import type { ScopeResolver } from "../auth.ts";
import { ConflictError, NotFoundError } from "../errors.ts";
import type { SystemCronDefinition } from "../index.ts";
import type { SessionServiceLike } from "../session-service.ts";
import {
  assertPatchAllowed,
  builtInSystemCron,
  type FireSystemCronResult,
  narrowToRepoScope,
  type ResolvedSystemCron,
  resolveAccountSystemCrons,
  resolveSystemCron,
  type SystemCronServiceLike,
  validateTimezone,
} from "../system-cron-service.ts";
import type { TaskServiceLike } from "../task-service.ts";
import type { TokenServiceLike } from "../token-service.ts";

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";

const DEF: ResolvedSystemCron = {
  id: "dep-audit",
  accountId: "default",
  name: "Dependency audit",
  schedule: "0 9 * * 1",
  timezone: "UTC",
  enabled: true,
  enabledAt: new Date("2026-11-14T00:00:00.000Z"),
  titleTemplate: "Audit {repo}",
  descriptionTemplate: "Audit {repo}",
  repoScope: "all",
  repos: [],
  maxOpenTasks: 3,
  createdAt: new Date("2026-11-14T00:00:00.000Z"),
  updatedAt: new Date("2026-11-14T00:00:00.000Z"),
  builtIn: false,
};

function tokenService(): TokenServiceLike {
  return {
    async create() {
      return { token: {} as never, rawToken: "" };
    },
    async validate(raw: string) {
      if (raw === ADMIN_TOKEN) return { id: "tok-admin", agentId: null };
      if (raw === AGENT_TOKEN) return { id: "tok-agent", agentId: "agent-1" };
      return null;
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
}

/** Mirrors SystemCronService: writes are admin-only, reads narrow by repo scope. */
const adminOnly = (principal: Principal) =>
  assertAdminForbidden(principal, "system-cron routes are admin-only");
const scopeOf = (principal: Principal): string[] | null =>
  principal.agentId === null ? null : (principal.repos ?? []);

type Call = { method: string; args: unknown[] };

function fakeService(
  opts: {
    fireResult?: FireSystemCronResult;
    fireError?: Error;
    defs?: ResolvedSystemCron[];
  } = {},
): SystemCronServiceLike & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    assertCanWrite: adminOnly,
    async list(principal, filters) {
      const agentRepos = scopeOf(principal);
      calls.push({
        method: "list",
        args: [
          {
            ...filters,
            accountId: resolveReadAccount(principal, filters.accountId),
            agentRepos,
          },
        ],
      });
      return (opts.defs ?? [DEF]).flatMap((d) => {
        const n = narrowToRepoScope(d, agentRepos);
        return n ? [n] : [];
      });
    },
    async create(principal, data, accountOverride) {
      adminOnly(principal);
      const accountId = resolveWriteAccount(principal, accountOverride);
      calls.push({ method: "create", args: [data, accountId] });
      return { ...DEF, ...data, accountId } as ResolvedSystemCron;
    },
    async update(principal, id, patch, accountOverride) {
      adminOnly(principal);
      const accountId = resolveWriteAccount(principal, accountOverride);
      assertPatchAllowed(id, patch);
      if (patch.timezone !== undefined) validateTimezone(patch.timezone);
      calls.push({ method: "update", args: [id, patch, accountId] });
      if (id !== DEF.id && id !== "docs-freshness")
        throw new NotFoundError("system cron not found");
      return { ...DEF, ...patch } as ResolvedSystemCron;
    },
    async setEnabled(principal, id, enabled, accountOverride) {
      adminOnly(principal);
      const accountId = resolveWriteAccount(principal, accountOverride);
      calls.push({ method: "setEnabled", args: [id, enabled, accountId] });
      return { ...DEF, enabled };
    },
    async delete(principal, id, accountOverride) {
      adminOnly(principal);
      const accountId = resolveWriteAccount(principal, accountOverride);
      calls.push({ method: "delete", args: [id, accountId] });
      if (builtInSystemCron(id))
        throw new ConflictError("built-in cannot be deleted");
      if (id !== DEF.id) throw new NotFoundError("system cron not found");
    },
    async fire(principal, id, input, accountOverride) {
      adminOnly(principal);
      const accountId = resolveWriteAccount(principal, accountOverride);
      calls.push({ method: "fire", args: [id, input, accountId] });
      if (opts.fireError) throw opts.fireError;
      return (
        opts.fireResult ?? {
          claimed: true,
          cronId: id,
          scheduledFor: "2026-11-14T09:00:00.000Z",
          slot: "20261114T090000Z",
          taskIds: ["SC-dep-audit-20261114T090000Z-org-repo"],
        }
      );
    },
    async lastTrigger(principal, id, accountOverride) {
      const accountId = resolveWriteAccount(principal, accountOverride);
      const agentRepos = scopeOf(principal);
      calls.push({ method: "lastTrigger", args: [id, accountId] });
      const def = (opts.defs ?? [DEF]).find((d) => d.id === id);
      if (!def || !narrowToRepoScope(def, agentRepos))
        throw new NotFoundError("system cron not found");
      return { scheduledFor: "2026-11-14T09:00:00.000Z" };
    },
    async recentTriggers(principal, id, limit, accountOverride, cursor) {
      const accountId = resolveWriteAccount(principal, accountOverride);
      const agentRepos = scopeOf(principal);
      calls.push({
        method: "recentTriggers",
        args: [id, limit, accountId, cursor],
      });
      const def = (opts.defs ?? [DEF]).find((d) => d.id === id);
      if (!def || !narrowToRepoScope(def, agentRepos))
        throw new NotFoundError("system cron not found");
      return {
        triggers: [
          {
            scheduledFor: "2026-11-14T09:00:00.000Z",
            claimedAt: "2026-11-14T09:00:01.000Z",
            taskCount: 2,
          },
        ],
      };
    },
  };
}

function makeApp(
  service: SystemCronServiceLike,
  scopeResolver?: ScopeResolver,
) {
  return createTaskStoreApp({
    scopeResolver,
    taskService: {} as TaskServiceLike,
    tokenService: tokenService(),
    sessionService: {} as SessionServiceLike,
    systemCronService: service,
    // account-consistency-7.1: resolver-less agent tokens need a configured
    // account (nothing defaults).
    standaloneAccountId: "default",
  });
}

function req(
  path: string,
  init: { method?: string; body?: unknown; token?: string | null } = {},
): Request {
  const headers: Record<string, string> = {};
  const token = init.token === undefined ? ADMIN_TOKEN : init.token;
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(`http://localhost${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

const FIRE_BODY = {
  scheduledFor: "2026-11-14T09:00:00Z",
  repos: ["org/repo"],
};

describe("/system-crons auth", () => {
  it("401s without a bearer token", async () => {
    const res = await makeApp(fakeService()).request(
      req("/system-crons", { token: null }),
    );
    expect(res.status).toBe(401);
  });

  it("403s agent tokens on every write route", async () => {
    const service = fakeService();
    const app = makeApp(service);
    const cases: Array<[string, string, unknown]> = [
      ["POST", "/system-crons", { ...DEF }],
      ["PATCH", "/system-crons/dep-audit", { name: "x" }],
      ["POST", "/system-crons/dep-audit/enable", undefined],
      ["POST", "/system-crons/dep-audit/disable", undefined],
      ["POST", "/system-crons/dep-audit/fire", FIRE_BODY],
    ];
    for (const [method, path, body] of cases) {
      const res = await app.request(
        req(path, { method, body, token: AGENT_TOKEN }),
      );
      expect(res.status).toBe(403);
    }
    expect(service.calls).toHaveLength(0);
  });

  it("lets agent tokens read the three GET routes, account-scoped", async () => {
    const service = fakeService();
    const app = makeApp(service);
    for (const path of [
      "/system-crons?accountId=other-acct",
      "/system-crons/dep-audit/last-trigger?accountId=other-acct",
      "/system-crons/dep-audit/triggers?accountId=other-acct",
    ]) {
      const res = await app.request(req(path, { token: AGENT_TOKEN }));
      expect(res.status).toBe(200);
    }
    expect(service.calls).toHaveLength(3);
    // Agent reads are pinned to the token's resolved account, never the
    // client-supplied ?accountId=.
    expect(service.calls[0].args[0]).toEqual({
      accountId: "default",
      enabled: undefined,
      agentRepos: [],
    });
    expect(service.calls[1].args[1]).toBe("default");
    expect(service.calls[2].args[2]).toBe("default");
  });
});

describe("GET /system-crons", () => {
  it("lists definitions, passing enabled + accountId filters", async () => {
    const service = fakeService();
    const res = await makeApp(service).request(
      req("/system-crons?enabled=true&accountId=acct-1"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { systemCrons: { id: string }[] };
    expect(body.systemCrons.map((d) => d.id)).toEqual(["dep-audit"]);
    expect(service.calls[0]).toEqual({
      method: "list",
      args: [{ accountId: "acct-1", enabled: true, agentRepos: null }],
    });
  });

  it("is unrestricted for admin without ?accountId=", async () => {
    const service = fakeService();
    await makeApp(service).request(req("/system-crons"));
    expect(service.calls[0].args[0]).toEqual({
      accountId: null,
      enabled: undefined,
      agentRepos: null,
    });
  });
});

describe("POST /system-crons", () => {
  it("201s and stamps the ?accountId= account", async () => {
    const service = fakeService();
    const res = await makeApp(service).request(
      req("/system-crons?accountId=acct-1", {
        method: "POST",
        body: {
          id: "dep-audit",
          name: "Dependency audit",
          schedule: "0 9 * * 1",
          titleTemplate: "Audit {repo}",
          descriptionTemplate: "Audit {repo}",
        },
      }),
    );
    expect(res.status).toBe(201);
    expect(service.calls[0].args[1]).toBe("acct-1");
  });

  it("422s naming accountId without ?accountId= (never the default account)", async () => {
    const service = fakeService();
    const res = await makeApp(service).request(
      req("/system-crons", {
        method: "POST",
        body: {
          id: "dep-audit",
          name: "Dependency audit",
          schedule: "0 9 * * 1",
          titleTemplate: "Audit {repo}",
          descriptionTemplate: "Audit {repo}",
        },
      }),
    );
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toContain(
      "accountId",
    );
    expect(service.calls).toEqual([]);
  });
});

describe("DELETE /system-crons/:id", () => {
  it("204s for a custom cron and passes the ?accountId= account", async () => {
    const service = fakeService();
    const res = await makeApp(service).request(
      req(`/system-crons/${DEF.id}?accountId=acct-1`, { method: "DELETE" }),
    );
    expect(res.status).toBe(204);
    expect(service.calls).toEqual([
      { method: "delete", args: [DEF.id, "acct-1"] },
    ]);
  });

  it("409s for a built-in id", async () => {
    const res = await makeApp(fakeService()).request(
      req("/system-crons/docs-freshness?accountId=acct-1", {
        method: "DELETE",
      }),
    );
    expect(res.status).toBe(409);
  });

  it("404s for an unknown id", async () => {
    const res = await makeApp(fakeService()).request(
      req("/system-crons/nope?accountId=acct-1", { method: "DELETE" }),
    );
    expect(res.status).toBe(404);
  });

  it("422s naming accountId without ?accountId=", async () => {
    const service = fakeService();
    const res = await makeApp(service).request(
      req(`/system-crons/${DEF.id}`, { method: "DELETE" }),
    );
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toContain(
      "accountId",
    );
    expect(service.calls).toEqual([]);
  });

  it("403s an agent token", async () => {
    const service = fakeService();
    const res = await makeApp(service).request(
      req(`/system-crons/${DEF.id}`, { method: "DELETE", token: AGENT_TOKEN }),
    );
    expect(res.status).toBe(403);
    expect(service.calls).toEqual([]);
  });
});

describe("POST /system-crons built-in id", () => {
  it("409s when the id is a built-in (real service conflict surfaced)", async () => {
    const service = fakeService();
    service.create = async () => {
      throw new ConflictError("built-in id");
    };
    const res = await makeApp(service).request(
      req("/system-crons?accountId=acct-1", {
        method: "POST",
        body: {
          id: "docs-freshness",
          name: "x",
          schedule: "0 9 * * 1",
          titleTemplate: "t {repo}",
          descriptionTemplate: "d {repo}",
        },
      }),
    );
    expect(res.status).toBe(409);
  });
});

describe("POST /system-crons timezone", () => {
  it("422s a non-UTC timezone", async () => {
    const res = await makeApp(fakeService()).request(
      req("/system-crons?accountId=default", {
        method: "POST",
        body: {
          id: "dep-audit",
          name: "n",
          schedule: "0 9 * * 1",
          timezone: "Europe/Paris",
          titleTemplate: "t",
          descriptionTemplate: "d",
        },
      }),
    );
    expect(res.status).toBe(422);
  });

  it("accepts UTC", async () => {
    const res = await makeApp(fakeService()).request(
      req("/system-crons?accountId=default", {
        method: "POST",
        body: {
          id: "dep-audit",
          name: "n",
          schedule: "0 9 * * 1",
          timezone: "UTC",
          titleTemplate: "t",
          descriptionTemplate: "d",
        },
      }),
    );
    expect(res.status).toBe(201);
  });
});

describe("repoScope / repos passthrough (CRS-1.1)", () => {
  it("POST forwards repoScope and repos to the service", async () => {
    const service = fakeService();
    const res = await makeApp(service).request(
      req("/system-crons?accountId=default", {
        method: "POST",
        body: {
          id: "dep-audit",
          name: "Dependency audit",
          schedule: "0 9 * * 1",
          titleTemplate: "Audit {repo}",
          descriptionTemplate: "Audit {repo}",
          repoScope: "selected",
          repos: ["acme/widgets"],
        },
      }),
    );
    expect(res.status).toBe(201);
    const data = service.calls[0].args[0] as Record<string, unknown>;
    expect(data.repoScope).toBe("selected");
    expect(data.repos).toEqual(["acme/widgets"]);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.repoScope).toBe("selected");
  });

  it("PATCH forwards repoScope and repos; GET exposes both", async () => {
    const service = fakeService();
    const app = makeApp(service);
    const res = await app.request(
      req("/system-crons/dep-audit?accountId=acct-1", {
        method: "PATCH",
        body: { repoScope: "selected", repos: ["acme/widgets"] },
      }),
    );
    expect(res.status).toBe(200);
    expect(service.calls[0].args[1]).toEqual({
      repoScope: "selected",
      repos: ["acme/widgets"],
    });
    const list = await app.request(req("/system-crons"));
    const { systemCrons } = (await list.json()) as {
      systemCrons: { repoScope: string; repos: string[] }[];
    };
    expect(systemCrons[0].repoScope).toBe("all");
    expect(systemCrons[0].repos).toEqual([]);
  });
});

describe("PATCH /system-crons/:id", () => {
  it("200s with the updated definition", async () => {
    const service = fakeService();
    const res = await makeApp(service).request(
      req("/system-crons/dep-audit?accountId=acct-1", {
        method: "PATCH",
        body: { schedule: "0 10 * * *" },
      }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { schedule: string }).schedule).toBe(
      "0 10 * * *",
    );
    expect(service.calls[0].args).toEqual([
      "dep-audit",
      { schedule: "0 10 * * *" },
      "acct-1",
    ]);
  });

  // System-owned fields of a platform default are read-only, so these cases
  // replace any test that edits a default definition's schedule or timezone.
  for (const [field, value] of [
    ["name", "x"],
    ["schedule", "0 10 * * *"],
    ["timezone", "UTC"],
    ["titleTemplate", "t {repo}"],
    ["descriptionTemplate", "d {repo}"],
  ] as const) {
    it(`422s ${field} on a default definition, naming the field`, async () => {
      const service = fakeService();
      const res = await makeApp(service).request(
        req("/system-crons/docs-freshness?accountId=acct-1", {
          method: "PATCH",
          body: { [field]: value },
        }),
      );
      expect(res.status).toBe(422);
      const { error } = (await res.json()) as { error: string };
      expect(error).toContain(field);
      expect(error).toContain("managed by the platform");
      expect(service.calls.filter((c) => c.method === "update")).toHaveLength(
        0,
      );
    });
  }

  it("still updates repoScope/repos on a default definition", async () => {
    const service = fakeService();
    const res = await makeApp(service).request(
      req("/system-crons/docs-freshness?accountId=acct-1", {
        method: "PATCH",
        body: { repoScope: "selected", repos: ["acme/widgets"] },
      }),
    );
    expect(res.status).toBe(200);
  });

  it("422s a non-UTC timezone on a custom definition", async () => {
    const res = await makeApp(fakeService()).request(
      req("/system-crons/dep-audit?accountId=acct-1", {
        method: "PATCH",
        body: { timezone: "America/New_York" },
      }),
    );
    expect(res.status).toBe(422);
  });

  it("accepts timezone UTC on a custom definition", async () => {
    const res = await makeApp(fakeService()).request(
      req("/system-crons/dep-audit?accountId=acct-1", {
        method: "PATCH",
        body: { timezone: "UTC", name: "n" },
      }),
    );
    expect(res.status).toBe(200);
  });

  it("404s an unknown id", async () => {
    const res = await makeApp(fakeService()).request(
      req("/system-crons/nope?accountId=acct-1", {
        method: "PATCH",
        body: { name: "x" },
      }),
    );
    expect(res.status).toBe(404);
  });
});

describe("POST /system-crons/:id/enable|disable", () => {
  it("enable sets enabled:true, disable sets enabled:false", async () => {
    const service = fakeService();
    const app = makeApp(service);
    const on = await app.request(
      req("/system-crons/dep-audit/enable?accountId=acct-1", {
        method: "POST",
      }),
    );
    const off = await app.request(
      req("/system-crons/dep-audit/disable?accountId=acct-1", {
        method: "POST",
      }),
    );
    expect(on.status).toBe(200);
    expect(off.status).toBe(200);
    expect(((await on.json()) as { enabled: boolean }).enabled).toBe(true);
    expect(((await off.json()) as { enabled: boolean }).enabled).toBe(false);
  });
});

describe("GET /system-crons/:id/last-trigger", () => {
  it("200s with the service's scheduledFor, passing the account scope", async () => {
    const service = fakeService();
    const res = await makeApp(service).request(
      req("/system-crons/dep-audit/last-trigger?accountId=acct-1"),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      scheduledFor: "2026-11-14T09:00:00.000Z",
    });
    expect(service.calls).toEqual([
      { method: "lastTrigger", args: ["dep-audit", "acct-1"] },
    ]);
  });

  it("404s an unknown id", async () => {
    const res = await makeApp(fakeService()).request(
      req("/system-crons/nope/last-trigger?accountId=acct-1"),
    );
    expect(res.status).toBe(404);
  });
});

describe("GET /system-crons/:id/triggers", () => {
  it("200s with the service's triggers, defaulting limit to 5", async () => {
    const service = fakeService();
    const res = await makeApp(service).request(
      req("/system-crons/dep-audit/triggers?accountId=acct-1"),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      triggers: [
        {
          scheduledFor: "2026-11-14T09:00:00.000Z",
          claimedAt: "2026-11-14T09:00:01.000Z",
          taskCount: 2,
        },
      ],
      nextCursor: null,
    });
    expect(service.calls).toEqual([
      {
        method: "recentTriggers",
        args: ["dep-audit", 5, "acct-1", undefined],
      },
    ]);
  });

  it("passes ?limit and ?accountId through", async () => {
    const service = fakeService();
    const res = await makeApp(service).request(
      req("/system-crons/dep-audit/triggers?limit=50&accountId=acct-1"),
    );
    expect(res.status).toBe(200);
    expect(service.calls).toEqual([
      {
        method: "recentTriggers",
        args: ["dep-audit", 50, "acct-1", undefined],
      },
    ]);
  });

  it.each(["0", "51", "abc", "1.5"])("400s invalid limit %s", async (limit) => {
    const service = fakeService();
    const res = await makeApp(service).request(
      req(`/system-crons/dep-audit/triggers?accountId=acct-1&limit=${limit}`),
    );
    expect(res.status).toBe(400);
    expect(service.calls).toEqual([]);
  });

  it("404s an unknown id", async () => {
    const res = await makeApp(fakeService()).request(
      req("/system-crons/nope/triggers?accountId=acct-1"),
    );
    expect(res.status).toBe(404);
  });
});

describe("POST /system-crons/:id/fire", () => {
  it("201s when this call claimed the slot", async () => {
    const service = fakeService();
    const res = await makeApp(service).request(
      req("/system-crons/dep-audit/fire?accountId=acct-1", {
        method: "POST",
        body: FIRE_BODY,
      }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as FireSystemCronResult;
    expect(body.claimed).toBe(true);
    expect(body.taskIds).toEqual(["SC-dep-audit-20261114T090000Z-org-repo"]);
    expect(service.calls[0].args).toEqual(["dep-audit", FIRE_BODY, "acct-1"]);
  });

  it("200s with claimed:false when the slot was already claimed", async () => {
    const res = await makeApp(
      fakeService({
        fireResult: {
          claimed: false,
          cronId: "dep-audit",
          scheduledFor: "2026-11-14T09:00:00.000Z",
          slot: "20261114T090000Z",
          taskIds: [],
        },
      }),
    ).request(
      req("/system-crons/dep-audit/fire?accountId=acct-1", {
        method: "POST",
        body: FIRE_BODY,
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as FireSystemCronResult;
    expect(body.claimed).toBe(false);
    expect(body.taskIds).toEqual([]);
  });

  it("propagates a disabled-definition conflict as 409", async () => {
    const res = await makeApp(
      fakeService({ fireError: new ConflictError("disabled") }),
    ).request(
      req("/system-crons/dep-audit/fire?accountId=acct-1", {
        method: "POST",
        body: FIRE_BODY,
      }),
    );
    expect(res.status).toBe(409);
  });

  it("accepts an empty repos list and passes it to the service", async () => {
    const service = fakeService({
      fireResult: {
        claimed: true,
        cronId: "dep-audit",
        scheduledFor: "2026-11-14T09:00:00.000Z",
        slot: "20261114T090000Z",
        taskIds: [],
      },
    });
    const body = { scheduledFor: "2026-11-14T09:00:00Z", repos: [] };
    const res = await makeApp(service).request(
      req("/system-crons/dep-audit/fire?accountId=acct-1", {
        method: "POST",
        body,
      }),
    );
    expect(res.status).toBe(201);
    expect(((await res.json()) as FireSystemCronResult).taskIds).toEqual([]);
    expect(service.calls[0].args).toEqual(["dep-audit", body, "acct-1"]);
  });

  it("400s a body missing repos", async () => {
    const res = await makeApp(fakeService()).request(
      req("/system-crons/dep-audit/fire?accountId=acct-1", {
        method: "POST",
        body: { scheduledFor: "2026-11-14T09:00:00Z" },
      }),
    );
    expect(res.status).toBe(400);
  });
});

describe("agent-token repo scope on system-cron reads", () => {
  const BASE = { ...DEF, repoScope: "selected" };
  const MIXED: ResolvedSystemCron = {
    ...BASE,
    id: "mixed",
    repos: ["acme/in-scope", "acme/secret", "other/secret"],
  };
  const OUTSIDE: ResolvedSystemCron = {
    ...BASE,
    id: "outside",
    repos: ["acme/secret"],
  };
  const ALL: ResolvedSystemCron = { ...DEF, id: "everything" };
  const defs = [MIXED, OUTSIDE, ALL];
  const resolver: ScopeResolver = async () => ({
    repos: ["acme/in-scope"],
    accountId: "default",
  });

  it("list narrows repos, omits empty intersections, keeps repoScope=all", async () => {
    const res = await makeApp(fakeService({ defs }), resolver).request(
      req("/system-crons", { token: AGENT_TOKEN }),
    );
    expect(res.status).toBe(200);
    const { systemCrons } = (await res.json()) as {
      systemCrons: { id: string; repos: string[] }[];
    };
    expect(systemCrons.map((d) => d.id)).toEqual(["mixed", "everything"]);
    expect(systemCrons[0].repos).toEqual(["acme/in-scope"]);
    expect(JSON.stringify(systemCrons)).not.toContain("secret");
  });

  it("last-trigger 200s for in-scope and all, 404s for no in-scope repo", async () => {
    const app = makeApp(fakeService({ defs }), resolver);
    const get = (id: string) =>
      app.request(
        req(`/system-crons/${id}/last-trigger`, { token: AGENT_TOKEN }),
      );
    expect((await get("mixed")).status).toBe(200);
    expect((await get("everything")).status).toBe(200);
    expect((await get("outside")).status).toBe(404);
  });

  it("triggers 200s for in-scope and all, 404s for no in-scope repo", async () => {
    const app = makeApp(fakeService({ defs }), resolver);
    const get = (id: string) =>
      app.request(req(`/system-crons/${id}/triggers`, { token: AGENT_TOKEN }));
    expect((await get("mixed")).status).toBe(200);
    expect((await get("everything")).status).toBe(200);
    expect((await get("outside")).status).toBe(404);
  });

  it("leaves admin reads unchanged (full repos, no 404)", async () => {
    const app = makeApp(fakeService({ defs }), resolver);
    const list = (await (await app.request(req("/system-crons"))).json()) as {
      systemCrons: { id: string; repos: string[] }[];
    };
    expect(list.systemCrons.map((d) => d.id)).toEqual([
      "mixed",
      "outside",
      "everything",
    ]);
    expect(list.systemCrons[0].repos).toHaveLength(3);
    const res = await app.request(
      req("/system-crons/outside/last-trigger?accountId=default"),
    );
    expect(res.status).toBe(200);
  });
});

/**
 * SCPA-1.3 route contract against a stateful fake that stores rows per
 * (accountId, id) and resolves them with the real pure resolver — the HTTP
 * plumbing is what is under test; the DB behaviour is covered in
 * system-cron-service.integration.test.ts.
 */
function perAccountService(): SystemCronServiceLike & {
  calls: Call[];
  rows: Map<string, SystemCronDefinition>;
} {
  const calls: Call[] = [];
  const rows = new Map<string, SystemCronDefinition>();
  const key = (accountId: string, id: string) => `${accountId}|${id}`;
  const find = (id: string, accountId: string) => {
    const cron = resolveSystemCron(
      accountId,
      builtInSystemCron(id),
      rows.get(key(accountId, id)) ?? null,
    );
    if (!cron) throw new NotFoundError(`system cron '${id}' not found`);
    return cron;
  };
  const unexpected = async (): Promise<never> => {
    throw new Error("not used by these tests");
  };
  return {
    calls,
    rows,
    assertCanWrite: adminOnly,
    async list(principal, filters) {
      const scope = resolveReadAccount(principal, filters.accountId);
      calls.push({ method: "list", args: [{ ...filters, accountId: scope }] });
      const all = [...rows.values()];
      const accounts =
        scope !== null ? [scope] : [...new Set(all.map((r) => r.accountId))];
      return accounts.flatMap((a) =>
        resolveAccountSystemCrons(a, all).filter(
          (d) => filters.enabled === undefined || d.enabled === filters.enabled,
        ),
      );
    },
    create: unexpected,
    update: unexpected,
    async setEnabled(principal, id, enabled, accountOverride) {
      const accountId = resolveWriteAccount(principal, accountOverride);
      calls.push({ method: "setEnabled", args: [id, enabled, accountId] });
      const cron = find(id, accountId);
      const now = new Date("2026-11-14T08:00:00.000Z");
      rows.set(key(accountId, id), {
        ...cron,
        enabled,
        enabledAt: enabled ? now : null,
        createdAt: cron.createdAt ?? now,
        updatedAt: now,
      });
      return find(id, accountId);
    },
    delete: unexpected,
    fire: unexpected,
    lastTrigger: unexpected,
    recentTriggers: unexpected,
  };
}

describe("per-account system crons (SCPA-1.3)", () => {
  it("enable?accountId=A enables for A while GET ?accountId=B shows it disabled", async () => {
    const service = perAccountService();
    const app = makeApp(service);
    const res = await app.request(
      req("/system-crons/docs-freshness/enable?accountId=acct-a", {
        method: "POST",
      }),
    );
    expect(res.status).toBe(200);
    const enabled = (await res.json()) as {
      accountId: string;
      enabled: boolean;
      builtIn: boolean;
    };
    expect(enabled).toMatchObject({
      accountId: "acct-a",
      enabled: true,
      builtIn: true,
    });

    const get = async (accountId: string) =>
      (
        (await (
          await app.request(req(`/system-crons?accountId=${accountId}`))
        ).json()) as {
          systemCrons: { id: string; enabled: boolean; builtIn: boolean }[];
        }
      ).systemCrons.find((d) => d.id === "docs-freshness");
    expect(await get("acct-a")).toMatchObject({ enabled: true });
    expect(await get("acct-b")).toMatchObject({
      enabled: false,
      builtIn: true,
    });
  });

  it("an admin listing without ?accountId= returns every account with a stored row", async () => {
    const service = perAccountService();
    const app = makeApp(service);
    await app.request(
      req("/system-crons/docs-freshness/enable?accountId=acct-a", {
        method: "POST",
      }),
    );
    const { systemCrons } = (await (
      await app.request(req("/system-crons"))
    ).json()) as { systemCrons: { accountId: string; createdAt: unknown }[] };
    expect(new Set(systemCrons.map((d) => d.accountId))).toEqual(
      new Set(["acct-a"]),
    );
    // A built-in with no stored row serialises null timestamps.
    expect(systemCrons.some((d) => d.createdAt === null)).toBe(true);
  });

  const noAccount: Array<[string, string, unknown]> = [
    ["PATCH", "/system-crons/docs-freshness", { repoScope: "all" }],
    ["PATCH", "/system-crons/docs-freshness", { name: "x" }],
    ["POST", "/system-crons/docs-freshness/enable", undefined],
    ["POST", "/system-crons/docs-freshness/disable", undefined],
    ["POST", "/system-crons/docs-freshness/fire", FIRE_BODY],
    ["GET", "/system-crons/docs-freshness/last-trigger", undefined],
    ["GET", "/system-crons/docs-freshness/triggers", undefined],
  ];
  for (const [method, path, body] of noAccount) {
    it(`admin ${method} ${path} without ?accountId= is 422 naming accountId and writes nothing`, async () => {
      const service = fakeService();
      const res = await makeApp(service).request(req(path, { method, body }));
      expect(res.status).toBe(422);
      expect(((await res.json()) as { error: string }).error).toContain(
        "accountId",
      );
      expect(service.calls).toEqual([]);
    });
  }

  it("an agent token lists only its own account", async () => {
    const service = perAccountService();
    const app = makeApp(service);
    for (const accountId of ["default", "acct-other"]) {
      await app.request(
        req(`/system-crons/docs-freshness/enable?accountId=${accountId}`, {
          method: "POST",
        }),
      );
    }
    for (const path of [
      "/system-crons",
      "/system-crons?accountId=acct-other",
    ]) {
      const res = await app.request(req(path, { token: AGENT_TOKEN }));
      expect(res.status).toBe(200);
      const { systemCrons } = (await res.json()) as {
        systemCrons: { accountId: string }[];
      };
      expect(systemCrons.length).toBeGreaterThan(0);
      expect(new Set(systemCrons.map((d) => d.accountId))).toEqual(
        new Set(["default"]),
      );
    }
  });
});

describe("principal builder (admin ?accountId= narrowing)", () => {
  it("passes the narrowed account to the service on GET /system-crons", async () => {
    const principals: Principal[] = [];
    const inner = fakeService();
    const service: SystemCronServiceLike = {
      ...inner,
      async list(principal, filters) {
        principals.push(principal);
        return inner.list(principal, filters);
      },
    };
    const res = await makeApp(service).request(
      req("/system-crons?accountId=acct-1"),
    );
    expect(res.status).toBe(200);
    expect(principals[0].agentId).toBeNull();
    expect(principals[0].accountId).toBe("acct-1");
  });
});
