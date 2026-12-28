/**
 * admin/src/coding/task-store-fetchers.system-crons.unit.test.ts
 *
 * SCR-1.1 / SCR-1.9 — system-cron fetchers (list, triggers, patch, enable /
 * disable) via an injected fetch double.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS, accountScope } from "./account-scope.ts";
import { createTaskStoreFetchers } from "./task-store-fetchers.ts";

function make(status = 200, body: unknown = { ok: true }) {
  const calls: {
    url: URL;
    method: string;
    auth: string | null;
    body?: string;
  }[] = [];
  const fetchers = createTaskStoreFetchers({
    url: "http://ts.test",
    adminToken: "tok",
    fetch: async (input, init) => {
      calls.push({
        url: new URL(input),
        method: init?.method ?? "GET",
        auth: new Headers(init?.headers).get("Authorization"),
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      return new Response(status === 204 ? null : JSON.stringify(body), {
        status,
      });
    },
  });
  return { fetchers, calls };
}

describe("system-cron fetchers", () => {
  it("fetchSystemCrons GETs /system-crons with the admin token", async () => {
    const { fetchers, calls } = make(200, { systemCrons: [] });
    expect(
      await fetchers.fetchSystemCrons<{ systemCrons: unknown[] }>(ALL_ACCOUNTS),
    ).toEqual({ systemCrons: [] });
    expect(calls[0]?.url.pathname).toBe("/system-crons");
    expect(calls[0]?.auth).toBe("Bearer tok");
  });

  it("every system-cron fetcher forwards the account as ?accountId=", async () => {
    const { fetchers, calls } = make(200, {
      systemCrons: [],
      triggers: [],
      runs: [],
    });
    await fetchers.fetchSystemCrons(accountScope("acct-a"));
    await fetchers.fetchSystemCronTriggers("c1", 5, accountScope("acct-a"));
    await fetchers.fetchLatestCronRunsByRepo("c1", accountScope("acct-a"));
    await fetchers.patchSystemCron("c1", {}, accountScope("acct-a"));
    await fetchers.setSystemCronEnabled("c1", true, accountScope("acct-a"));
    await fetchers.createSystemCron({ id: "c1" }, accountScope("acct-a"));
    await fetchers.deleteSystemCron("c1", accountScope("acct-a"));
    expect(calls).toHaveLength(7);
    for (const c of calls)
      expect(c.url.searchParams.get("accountId")).toBe("acct-a");
  });

  it("fetchSystemCronTriggers encodes the id and sends limit", async () => {
    const { fetchers, calls } = make(200, { triggers: [] });
    await fetchers.fetchSystemCronTriggers<unknown>("a/b", 5, ALL_ACCOUNTS);
    expect(calls[0]?.url.pathname).toBe("/system-crons/a%2Fb/triggers");
    expect(calls[0]?.url.searchParams.get("limit")).toBe("5");
  });

  it("fetchLatestCronRunsByRepo GETs /cron-runs/latest-by-repo with only cronId", async () => {
    const { fetchers, calls } = make(200, { runs: [] });
    await fetchers.fetchLatestCronRunsByRepo<unknown>(
      "dep-audit",
      ALL_ACCOUNTS,
    );
    expect(calls[0]?.url.pathname).toBe("/cron-runs/latest-by-repo");
    expect(calls[0]?.url.searchParams.get("cronId")).toBe("dep-audit");
    expect(calls[0]?.url.searchParams.has("repo")).toBe(false);
  });

  it("patchSystemCron PATCHes JSON and returns the body", async () => {
    const { fetchers, calls } = make();
    expect(
      await fetchers.patchSystemCron("c1", { enabled: false }, ALL_ACCOUNTS),
    ).toEqual({
      ok: true,
    });
    expect(calls[0]?.method).toBe("PATCH");
    expect(calls[0]?.body).toBe(JSON.stringify({ enabled: false }));
  });

  it("patchSystemCron resolves null on 404 and throws on other errors", async () => {
    expect(
      await make(404).fetchers.patchSystemCron("c1", {}, ALL_ACCOUNTS),
    ).toBeNull();
    await expect(
      make(500).fetchers.patchSystemCron("c1", {}, ALL_ACCOUNTS),
    ).rejects.toThrow(/PATCH \/system-crons\/c1 → 500/);
  });

  it("setSystemCronEnabled POSTs enable/disable", async () => {
    const on = make();
    await on.fetchers.setSystemCronEnabled("c1", true, ALL_ACCOUNTS);
    expect(on.calls[0]?.method).toBe("POST");
    expect(on.calls[0]?.url.pathname).toBe("/system-crons/c1/enable");
    const off = make();
    await off.fetchers.setSystemCronEnabled("c1", false, ALL_ACCOUNTS);
    expect(off.calls[0]?.url.pathname).toBe("/system-crons/c1/disable");
  });

  it("setSystemCronEnabled resolves null on 404 and throws on other errors", async () => {
    expect(
      await make(404).fetchers.setSystemCronEnabled("c1", true, ALL_ACCOUNTS),
    ).toBeNull();
    await expect(
      make(500).fetchers.setSystemCronEnabled("c1", false, ALL_ACCOUNTS),
    ).rejects.toThrow(/POST \/system-crons\/c1\/disable → 500/);
  });
});

describe("create and delete system-cron fetchers", () => {
  it("createSystemCron POSTs the JSON body and returns the created cron", async () => {
    const { fetchers, calls } = make(201, { id: "c1" });
    expect(
      await fetchers.createSystemCron({ id: "c1" }, accountScope("a")),
    ).toEqual({
      id: "c1",
    });
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url.pathname).toBe("/system-crons");
    expect(calls[0]?.body).toBe('{"id":"c1"}');
  });

  it("createSystemCron throws a rejection carrying status and message", async () => {
    const { fetchers } = make(409, { error: "already exists" });
    const err = await fetchers
      .createSystemCron({ id: "c1" }, accountScope("a"))
      .catch((e: unknown) => e);
    expect((err as { status?: number }).status).toBe(409);
    expect((err as Error).message).toContain("already exists");
  });

  it("deleteSystemCron DELETEs, resolves true on 204, null on 404, throws otherwise", async () => {
    const ok = make(204, null);
    expect(await ok.fetchers.deleteSystemCron("a/b", accountScope("x"))).toBe(
      true,
    );
    expect(ok.calls[0]?.method).toBe("DELETE");
    expect(ok.calls[0]?.url.pathname).toBe("/system-crons/a%2Fb");
    expect(
      await make(404).fetchers.deleteSystemCron("c1", ALL_ACCOUNTS),
    ).toBeNull();
    const err = await make(409, { error: "built in" })
      .fetchers.deleteSystemCron("c1", ALL_ACCOUNTS)
      .catch((e: unknown) => e);
    expect((err as { status?: number }).status).toBe(409);
  });
});

describe("system-cron rejections", () => {
  it("expose the store's own message as detail", async () => {
    const { fetchers } = make(422, { error: "Name is required." });
    const err = await fetchers
      .createSystemCron({ id: "c1" }, accountScope("a"))
      .catch((e: unknown) => e);
    expect((err as { status?: number }).status).toBe(422);
    expect((err as { detail?: string }).detail).toBe("Name is required.");
  });
});

describe("fetchBlockedSystemCronTasks", () => {
  it("GETs blocked system-cron tasks with a projection, scoped to the account", async () => {
    const { fetchers, calls } = make(200, {
      tasks: [{ id: "t1" }],
      nextCursor: null,
    });
    expect(
      await fetchers.fetchBlockedSystemCronTasks<{ id: string }>(
        accountScope("acct-a"),
      ),
    ).toEqual([{ id: "t1" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.pathname).toBe("/tasks");
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({
      source: "system-cron",
      status: "blocked",
      fields: "repo,originRef,blockedReason,blockedAt",
      limit: "1000",
      accountId: "acct-a",
    });
  });

  it("follows nextCursor until it is null", async () => {
    const cursors: (string | null)[] = [];
    const fetchers = createTaskStoreFetchers({
      url: "http://ts.test",
      adminToken: "tok",
      fetch: async (input) => {
        const cursor = new URL(input).searchParams.get("cursor");
        cursors.push(cursor);
        return Response.json(
          cursor
            ? { tasks: [{ id: "t2" }], nextCursor: null }
            : { tasks: [{ id: "t1" }], nextCursor: "c1" },
        );
      },
    });
    expect(
      await fetchers.fetchBlockedSystemCronTasks<{ id: string }>(ALL_ACCOUNTS),
    ).toEqual([{ id: "t1" }, { id: "t2" }]);
    expect(cursors).toEqual([null, "c1"]);
  });

  it("throws on a non-2xx", async () => {
    const { fetchers } = make(500, {});
    await expect(
      fetchers.fetchBlockedSystemCronTasks(ALL_ACCOUNTS),
    ).rejects.toThrow("500");
  });
});
