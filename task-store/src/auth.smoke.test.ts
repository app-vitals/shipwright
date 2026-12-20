/**
 * task-store/src/auth.smoke.test.ts
 *
 * Smoke tests for the bearer auth middleware. Tests run in-process via a
 * minimal Hono app — no real HTTP socket, no real DB.
 *
 * Covers:
 *   1. Base 401 paths: missing Authorization header, malformed non-"Bearer "
 *      header, and an invalid/unknown token
 *   2. Scope resolver integration:
 *      a. When resolver returns repos, c.get('repos') is populated for agent tokens
 *      b. No scope resolver (URL not set path) → repos defaults to [] and the
 *         account is the standalone account, else no access
 *      c. Scope resolver throws → repos defaults to [] (no crash)
 *      d. Admin token (agentId null) → repos = null (unrestricted), resolver not called
 *      e. scopeDegraded distinguishes "the resolver call itself failed" from
 *         "the resolver succeeded and legitimately returned []" — both leave
 *         repos: [] unchanged, so this is the signal that tells them apart
 *   3. Shared Caller (AOB-3.3):
 *      a. Admin token → caller = {name: 'admin', scope: '*'}
 *      b. Agent token → caller = {name: agentId, scope: agentId}
 */

import { describe, expect, it } from "bun:test";
import type { Caller } from "@app-vitals/agent-lib/request-context";
import { Hono } from "hono";
import { resolveAccountScope, resolveWriteAccountId } from "./account-scope.ts";
import type {
  ScopeResolution,
  ScopeResolver,
  TaskStoreAuthEnv,
} from "./auth.ts";
import { createBearerAuthMiddleware, NO_ACCESS_ACCOUNT_ID } from "./auth.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { AccountChoiceRequiredError } from "./errors.ts";
import type { TokenServiceLike } from "./token-service.ts";

// ─── Fakes ────────────────────────────────────────────────────────────────────

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";
const AGENT_ID = "agent-42";

function fakeAdminTokenService(): Pick<TokenServiceLike, "validate"> {
  return {
    async validate(raw: string) {
      return raw === ADMIN_TOKEN ? { id: "tok-admin", agentId: null } : null;
    },
  };
}

function fakeAgentTokenService(): Pick<TokenServiceLike, "validate"> {
  return {
    async validate(raw: string) {
      return raw === AGENT_TOKEN
        ? { id: "tok-agent", agentId: AGENT_ID }
        : null;
    },
  };
}

/** Build a minimal Hono app that mounts the bearer auth middleware and exposes
 *  the resolved `repos`/`scopeDegraded` on GET /whoami for inspection. */
function makeAuthApp(
  tokenService: Pick<TokenServiceLike, "validate">,
  scopeResolver?: ScopeResolver,
  standaloneAccountId?: string,
) {
  const app = new Hono<TaskStoreAuthEnv>();
  app.use(
    "*",
    createBearerAuthMiddleware({
      tokenService,
      scopeResolver,
      standaloneAccountId,
    }),
  );
  app.get("/whoami", (c) => {
    return c.json({
      tokenId: c.get("tokenId"),
      agentId: c.get("agentId"),
      repos: c.get("repos"),
      caller: c.get("caller"),
      scopeDegraded: c.get("scopeDegraded"),
      accountId: c.get("accountId"),
    });
  });
  app.get("/scope", (c) => c.json({ scope: resolveAccountScope(c) }));
  app.get("/write-account", (c) =>
    c.json({ accountId: resolveWriteAccountId(c) }),
  );
  return app;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("bearer auth middleware — base 401 paths", () => {
  it("returns 401 with WWW-Authenticate: Bearer when the Authorization header is absent", async () => {
    const app = makeAuthApp(fakeAdminTokenService());
    const res = await app.request("/whoami");

    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Unauthorized");
  });

  it("returns 401 when the Authorization header is present but not a Bearer scheme", async () => {
    const app = makeAuthApp(fakeAdminTokenService());
    const res = await app.request("/whoami", {
      headers: { Authorization: `Basic ${btoa("user:pass")}` },
    });

    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
  });

  it("returns 401 when the Authorization header is malformed (missing 'Bearer ' prefix)", async () => {
    const app = makeAuthApp(fakeAdminTokenService());
    const res = await app.request("/whoami", {
      headers: { Authorization: ADMIN_TOKEN },
    });

    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
  });

  it("returns 401 with invalid_token error when the token does not validate", async () => {
    const app = makeAuthApp(fakeAdminTokenService());
    const res = await app.request("/whoami", {
      headers: { Authorization: "Bearer not-a-real-token" },
    });

    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe(
      'Bearer error="invalid_token"',
    );
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Unauthorized");
  });

  it("accepts a valid token and sets tokenId/agentId on the context", async () => {
    const app = makeAuthApp(fakeAdminTokenService());
    const res = await app.request("/whoami", {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { tokenId: string; agentId: null };
    expect(body.tokenId).toBe("tok-admin");
    expect(body.agentId).toBeNull();
  });
});

describe("bearer auth middleware — scope resolver", () => {
  it("populates repos from scope resolver for agent tokens", async () => {
    const resolver = async (_agentId: string) => ({
      repos: ["org/repo-a", "org/repo-b"],
      accountId: null,
    });

    const app = makeAuthApp(fakeAgentTokenService(), resolver);
    const res = await app.request("/whoami", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { repos: string[] };
    expect(body.repos).toEqual(["org/repo-a", "org/repo-b"]);
  });

  it("defaults repos to [] when no scope resolver is provided", async () => {
    // No scopeResolver passed — simulates URL not set.
    const app = makeAuthApp(fakeAgentTokenService());
    const res = await app.request("/whoami", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { repos: string[] };
    expect(body.repos).toEqual([]);
  });

  it("defaults repos to [] when scope resolver throws (no crash)", async () => {
    const resolver = async (_agentId: string): Promise<ScopeResolution> => {
      throw new Error("agents service unavailable");
    };

    const app = makeAuthApp(fakeAgentTokenService(), resolver);
    const res = await app.request("/whoami", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { repos: string[] };
    expect(body.repos).toEqual([]);
  });

  it("admin tokens always get repos: null (unrestricted) and scope resolver is not called", async () => {
    let resolverCalled = false;
    const resolver = async (_agentId: string) => {
      resolverCalled = true;
      return { repos: ["org/should-not-appear"], accountId: "acct-x" };
    };

    const app = makeAuthApp(fakeAdminTokenService(), resolver);
    const res = await app.request("/whoami", {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      repos: string[] | null;
      agentId: string | null;
    };
    expect(body.agentId).toBeNull();
    expect(body.repos).toBeNull();
    expect(resolverCalled).toBe(false);
  });

  it("sets scopeDegraded: true when the scope resolver throws/rejects", async () => {
    const resolver = async (_agentId: string): Promise<ScopeResolution> => {
      throw new Error("agents service unavailable");
    };

    const app = makeAuthApp(fakeAgentTokenService(), resolver);
    const res = await app.request("/whoami", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      repos: string[];
      scopeDegraded: boolean;
    };
    expect(body.repos).toEqual([]);
    expect(body.scopeDegraded).toBe(true);
  });

  it("sets scopeDegraded: false when the resolver resolves to a legitimate empty array", async () => {
    const resolver = async (_agentId: string): Promise<ScopeResolution> => ({
      repos: [],
      accountId: null,
    });

    const app = makeAuthApp(fakeAgentTokenService(), resolver);
    const res = await app.request("/whoami", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      repos: string[];
      scopeDegraded: boolean;
    };
    expect(body.repos).toEqual([]);
    expect(body.scopeDegraded).toBe(false);
  });

  it("always sets scopeDegraded: false for admin tokens (resolver not called)", async () => {
    let resolverCalled = false;
    const resolver = async (_agentId: string) => {
      resolverCalled = true;
      return { repos: ["org/should-not-appear"], accountId: "acct-x" };
    };

    const app = makeAuthApp(fakeAdminTokenService(), resolver);
    const res = await app.request("/whoami", {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      agentId: string | null;
      repos: string[] | null;
      scopeDegraded: boolean;
    };
    expect(body.agentId).toBeNull();
    expect(body.repos).toBeNull();
    expect(body.scopeDegraded).toBe(false);
    expect(resolverCalled).toBe(false);
  });
});

describe("bearer auth middleware — shared Caller", () => {
  it("sets caller = {name: 'admin', scope: '*'} for admin tokens", async () => {
    const app = makeAuthApp(fakeAdminTokenService());
    const res = await app.request("/whoami", {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { caller: Caller };
    expect(body.caller).toEqual({ name: "admin", scope: "*" });
  });

  it("sets caller = {name: agentId, scope: agentId} for agent tokens", async () => {
    const app = makeAuthApp(fakeAgentTokenService());
    const res = await app.request("/whoami", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { caller: Caller };
    expect(body.caller).toEqual({ name: AGENT_ID, scope: AGENT_ID });
  });
});

describe("bearer auth middleware — account scope", () => {
  const whoami = async (app: ReturnType<typeof makeAuthApp>, token: string) =>
    (await (
      await app.request("/whoami", {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json()) as {
      accountId: string | null;
      repos: string[];
      scopeDegraded: boolean;
    };

  it("gives an agent the accountId its resolver returned", async () => {
    const app = makeAuthApp(fakeAgentTokenService(), async () => ({
      repos: ["org/a"],
      accountId: "acct-x",
    }));
    expect((await whoami(app, AGENT_TOKEN)).accountId).toBe("acct-x");
  });

  it("gives an unassigned agent (resolver accountId null) no access, not the default account", async () => {
    const app = makeAuthApp(fakeAgentTokenService(), async () => ({
      repos: ["org/a"],
      accountId: null,
    }));
    const body = await whoami(app, AGENT_TOKEN);
    expect(body.accountId).toBe(NO_ACCESS_ACCOUNT_ID);
    expect(body.accountId).not.toBe(DEFAULT_ACCOUNT_ID);
    expect(body.scopeDegraded).toBe(false);
  });

  it("gives an agent no access when no resolver and no standalone account are configured", async () => {
    const app = makeAuthApp(fakeAgentTokenService());
    const body = await whoami(app, AGENT_TOKEN);
    expect(body.accountId).toBe(NO_ACCESS_ACCOUNT_ID);
    expect(body.accountId).not.toBe(DEFAULT_ACCOUNT_ID);
    expect(body.repos).toEqual([]);
    expect(body.scopeDegraded).toBe(false);
  });

  it("gives an agent the standalone account when no resolver is configured", async () => {
    const app = makeAuthApp(fakeAgentTokenService(), undefined, "acct-solo");
    expect((await whoami(app, AGENT_TOKEN)).accountId).toBe("acct-solo");
  });

  it("ignores the standalone account when a resolver is configured", async () => {
    const app = makeAuthApp(
      fakeAgentTokenService(),
      async () => ({ repos: [], accountId: null }),
      "acct-solo",
    );
    expect((await whoami(app, AGENT_TOKEN)).accountId).toBe(
      NO_ACCESS_ACCOUNT_ID,
    );
  });

  it("gives admin tokens accountId null (unrestricted)", async () => {
    const app = makeAuthApp(fakeAdminTokenService(), async () => ({
      repos: [],
      accountId: "acct-x",
    }));
    expect((await whoami(app, ADMIN_TOKEN)).accountId).toBeNull();
  });

  it("fails closed when the resolver rejects: degraded, no repos, never the default account", async () => {
    const app = makeAuthApp(fakeAgentTokenService(), async () => {
      throw new Error("agents service unavailable");
    });
    const body = await whoami(app, AGENT_TOKEN);
    expect(body.scopeDegraded).toBe(true);
    expect(body.repos).toEqual([]);
    expect(body.accountId).toBe(NO_ACCESS_ACCOUNT_ID);
    expect(body.accountId).not.toBe(DEFAULT_ACCOUNT_ID);
  });

  it.each([
    ["missing accountId", { repos: [] }],
    ["non-string accountId", { repos: [], accountId: 7 }],
    ["non-array repos", { repos: "x", accountId: null }],
    ["an array", []],
    ["null", null],
  ])(
    "fails closed when the resolver returns a malformed shape (%s)",
    async (_n, shape) => {
      const app = makeAuthApp(
        fakeAgentTokenService(),
        async () => shape as unknown as ScopeResolution,
      );
      const body = await whoami(app, AGENT_TOKEN);
      expect(body.scopeDegraded).toBe(true);
      expect(body.repos).toEqual([]);
      expect(body.accountId).toBe(NO_ACCESS_ACCOUNT_ID);
    },
  );

  it("ignores ?accountId= for agent tokens", async () => {
    const app = makeAuthApp(fakeAgentTokenService(), async () => ({
      repos: [],
      accountId: "acct-x",
    }));
    const res = await app.request("/scope?accountId=acct-other", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(await res.json()).toEqual({ scope: "acct-x" });
  });

  it("honors ?accountId= for admin tokens, unrestricted without it", async () => {
    const app = makeAuthApp(fakeAdminTokenService());
    const headers = { Authorization: `Bearer ${ADMIN_TOKEN}` };
    expect(
      await (await app.request("/scope?accountId=acct-y", { headers })).json(),
    ).toEqual({ scope: "acct-y" });
    expect(await (await app.request("/scope", { headers })).json()).toEqual({
      scope: null,
    });
  });

  it("resolveWriteAccountId: agent token → resolved account, ignoring ?accountId=", async () => {
    const app = makeAuthApp(fakeAgentTokenService(), async () => ({
      repos: [],
      accountId: "acct-x",
    }));
    const res = await app.request("/write-account?accountId=acct-other", {
      headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(await res.json()).toEqual({ accountId: "acct-x" });
  });

  it("resolveWriteAccountId: admin token → ?accountId=, else a 422 naming accountId", async () => {
    const app = makeAuthApp(fakeAdminTokenService());
    app.onError((err, c) => {
      if (err instanceof AccountChoiceRequiredError) {
        return c.json(
          { ...err.details, error: err.message },
          err.statusCode as 422,
        );
      }
      throw err;
    });
    const headers = { Authorization: `Bearer ${ADMIN_TOKEN}` };
    expect(
      await (
        await app.request("/write-account?accountId=acct-y", { headers })
      ).json(),
    ).toEqual({ accountId: "acct-y" });
    const res = await app.request("/write-account", { headers });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; reason: string };
    expect(body.error).toContain("accountId");
    expect(body.reason).toBe("account_required");
  });
});

describe("principal on context", () => {
  it("exposes SYSTEM_PRINCIPAL for admin and a scoped principal for agents", async () => {
    const { SYSTEM_PRINCIPAL } = await import("./access-policy.ts");
    const mk = async (agentId: string | null) => {
      const app = new Hono<TaskStoreAuthEnv>();
      app.use(
        "*",
        createBearerAuthMiddleware({
          tokenService: {
            validate: async () => ({ id: "t", agentId, readOnly: false }),
          } as unknown as TokenServiceLike,
          scopeResolver: async () => ({ repos: ["org/r"], accountId: "acc" }),
        }),
      );
      app.get("/", (c) =>
        c.json({
          same: c.get("principal") === SYSTEM_PRINCIPAL,
          p: c.get("principal"),
        }),
      );
      const r = await app.request("/", {
        headers: { Authorization: "Bearer x" },
      });
      return r.json();
    };
    expect((await mk(null)).same).toBe(true);
    expect((await mk("a1")).p).toEqual({
      agentId: "a1",
      repos: ["org/r"],
      accountId: "acc",
    });
  });
});
