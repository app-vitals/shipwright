/**
 * task-store/src/routes/cron-runs.latest-by-repo.unit.test.ts
 *
 * Param validation for GET /cron-runs/latest-by-repo, with a stub service so
 * no database is involved.
 */

import { describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "../app.ts";
import type { RepoCronRunServiceLike } from "../repo-cron-run-service.ts";
import type { SessionServiceLike } from "../session-service.ts";
import type { TaskServiceLike } from "../task-service.ts";
import type { TokenServiceLike } from "../token-service.ts";

const ADMIN = { Authorization: "Bearer admin-token" };

function makeApp() {
  const calls: Array<{ cronId: string; repos?: string[] }> = [];
  const repoCronRunService = {
    async latestByRepo(cronId: string, repos?: string[]) {
      calls.push({ cronId, repos });
      return [];
    },
  } as unknown as RepoCronRunServiceLike;
  const tokenService = {
    async validate(raw: string) {
      return raw === "admin-token" ? { id: "tok-1", agentId: null } : null;
    },
  } as unknown as TokenServiceLike;
  const app = createTaskStoreApp({
    taskService: {} as TaskServiceLike,
    tokenService,
    sessionService: {} as SessionServiceLike,
    repoCronRunService,
  });
  return { app, calls };
}

describe("GET /cron-runs/latest-by-repo param validation", () => {
  it("400s when cronId is missing", async () => {
    const { app, calls } = makeApp();
    const res = await app.request("/cron-runs/latest-by-repo", {
      headers: ADMIN,
    });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("400s on a malformed or empty repos filter", async () => {
    const { app, calls } = makeApp();
    for (const repos of ["notarepo", "org/a,bad", ","]) {
      const res = await app.request(
        `/cron-runs/latest-by-repo?cronId=c&repos=${encodeURIComponent(repos)}`,
        { headers: ADMIN },
      );
      expect(res.status).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  it("passes cronId and a parsed repos filter to the service", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      "/cron-runs/latest-by-repo?cronId=c&repos=org%2Fa,%20org%2Fb",
      { headers: ADMIN },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ runs: [] });
    expect(calls).toEqual([{ cronId: "c", repos: ["org/a", "org/b"] }]);
  });

  it("omits the filter when repos is absent", async () => {
    const { app, calls } = makeApp();
    const res = await app.request("/cron-runs/latest-by-repo?cronId=c", {
      headers: ADMIN,
    });
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ cronId: "c", repos: undefined }]);
  });

  it("returns an empty list from the default no-op service", async () => {
    const tokenService = {
      async validate(raw: string) {
        return raw === "admin-token" ? { id: "tok-1", agentId: null } : null;
      },
    } as unknown as TokenServiceLike;
    const app = createTaskStoreApp({
      taskService: {} as TaskServiceLike,
      tokenService,
      sessionService: {} as SessionServiceLike,
    });
    const res = await app.request("/cron-runs/latest-by-repo?cronId=c", {
      headers: ADMIN,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ runs: [] });
  });
});
