/**
 * task-store/src/admin-only-principal.integration.test.ts
 *
 * Agent-token denial on every admin-only token and system-cron operation,
 * exercised end to end: real route + real service. The Prisma client is a
 * proxy that throws on any access, so each 403 also proves the service
 * refused the Principal before touching data (fail-closed). Admin and
 * read-only system-cron paths are covered in the service/smoke suites.
 */

import { describe, expect, it } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import {
  type Principal,
  principalFromAuth,
  SYSTEM_PRINCIPAL,
} from "./access-policy.ts";
import type { TaskStoreAuthEnv } from "./auth.ts";
import { ApiError } from "./errors.ts";
import type { PrismaClient } from "./prisma-client.ts";
import { createSystemCronsRoutes } from "./routes/system-crons.ts";
import { createTokensRoutes } from "./routes/tokens.ts";
import { SystemCronService } from "./system-cron-service.ts";
import { TaskTokenService } from "./token-service.ts";

const untouchedPrisma = new Proxy(
  {},
  {
    get() {
      throw new Error("prisma must not be reached for a denied principal");
    },
  },
) as unknown as PrismaClient;

/** Mounts `routes` at `base` for a caller with the given auth context. */
function appFor(
  base: string,
  routes: OpenAPIHono<TaskStoreAuthEnv>,
  auth: { agentId: string | null; repos: string[] | null },
) {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();
  app.onError((err, c) =>
    err instanceof ApiError
      ? c.json({ error: err.message }, err.statusCode as 403)
      : c.json({ error: String(err) }, 500),
  );
  app.use("*", async (c, next) => {
    c.set("tokenId", "tok");
    c.set("agentId", auth.agentId);
    c.set("repos", auth.repos);
    c.set("accountId", auth.agentId === null ? null : "acct-1");
    await next();
  });
  app.route(base, routes);
  return app;
}

const AGENT = { agentId: "agent-1", repos: ["org/repo"] };
const JSON_HEADERS = { "content-type": "application/json" };

describe("token management denies agent tokens (real TaskTokenService)", () => {
  const app = appFor(
    "/tokens",
    createTokensRoutes(new TaskTokenService(untouchedPrisma)),
    AGENT,
  );
  const cases: Array<[string, string, string, unknown?]> = [
    ["list", "GET", "/tokens"],
    ["create", "POST", "/tokens", { label: "x" }],
    ["update", "PATCH", "/tokens/tok-1", { label: "x" }],
    ["revoke", "DELETE", "/tokens/tok-1"],
    // Schema-invalid bodies: the admin gate runs before body validation, so
    // an agent gets 403, not 400.
    ["create (invalid body)", "POST", "/tokens", { label: 5 }],
    ["update (invalid body)", "PATCH", "/tokens/tok-1", { label: 5 }],
  ];
  for (const [name, method, path, body] of cases) {
    it(`${name}: 403 token management requires an admin token`, async () => {
      const res = await app.request(path, {
        method,
        headers: JSON_HEADERS,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe(
        "token management requires an admin token",
      );
    });
  }
});

describe("system-cron writes deny agent tokens (real SystemCronService)", () => {
  const app = appFor(
    "/system-crons",
    createSystemCronsRoutes(new SystemCronService(untouchedPrisma)),
    AGENT,
  );
  const cases: Array<[string, string, string, unknown?]> = [
    [
      "create",
      "POST",
      "/system-crons",
      {
        id: "x",
        name: "x",
        schedule: "0 9 * * *",
        titleTemplate: "t",
        descriptionTemplate: "d",
      },
    ],
    ["patch", "PATCH", "/system-crons/dep-audit", { name: "x" }],
    ["delete", "DELETE", "/system-crons/x"],
    ["enable", "POST", "/system-crons/dep-audit/enable"],
    ["disable", "POST", "/system-crons/dep-audit/disable"],
    [
      "fire",
      "POST",
      "/system-crons/dep-audit/fire",
      { scheduledFor: "2026-11-14T09:00:00Z", repos: ["org/repo"] },
    ],
  ];
  for (const [name, method, path, body] of cases) {
    it(`${name}: 403 system-cron routes are admin-only`, async () => {
      const res = await app.request(path, {
        method,
        headers: JSON_HEADERS,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe(
        "system-cron routes are admin-only",
      );
    });
  }
});

describe("services refuse a non-admin Principal directly", () => {
  const agent: Principal = principalFromAuth({
    agentId: "agent-1",
    repos: ["org/repo"],
    accountId: "acct-1",
  });
  const tokens = new TaskTokenService(untouchedPrisma);
  const crons = new SystemCronService(untouchedPrisma);
  const forbidden = (p: Promise<unknown>) =>
    expect(p).rejects.toMatchObject({ statusCode: 403 });

  it("TokenService: list/create/update/revoke", async () => {
    await forbidden(tokens.list(agent));
    await forbidden(tokens.create(agent, "x"));
    await forbidden(tokens.update(agent, "t", { label: "x" }));
    await forbidden(tokens.revoke(agent, "t"));
  });

  it("SystemCronService: create/update/delete/setEnabled/fire", async () => {
    await forbidden(crons.create(agent, {} as never, "acct-1"));
    await forbidden(crons.update(agent, "x", {}, "acct-1"));
    await forbidden(crons.delete(agent, "x", "acct-1"));
    await forbidden(crons.setEnabled(agent, "x", true, "acct-1"));
    await forbidden(crons.setEnabled(agent, "x", false, "acct-1"));
    await forbidden(
      crons.fire(
        agent,
        "x",
        { scheduledFor: "2026-11-14T09:00:00Z", repos: [] },
        "acct-1",
      ),
    );
  });

  it("an empty-scope (fail-closed) agent principal is also refused", async () => {
    const noScope = principalFromAuth({
      agentId: "agent-1",
      repos: null,
      accountId: null,
    });
    await forbidden(tokens.list(noScope));
    await forbidden(crons.delete(noScope, "x", "acct-1"));
  });

  it("SYSTEM_PRINCIPAL passes the admin gate", async () => {
    // Reaches prisma (the throwing proxy), proving the gate let it through.
    await expect(tokens.list(SYSTEM_PRINCIPAL)).rejects.toThrow(
      /prisma must not be reached/,
    );
  });
});
