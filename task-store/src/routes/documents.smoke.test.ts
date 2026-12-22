/**
 * task-store/src/routes/documents.smoke.test.ts
 *
 * Smoke tests for the /documents routes via in-process app.request() against
 * a recording fake DocumentService (PLU-2.2). Service behaviour is covered by
 * document-service.integration.test.ts; this covers the HTTP contract.
 */

import { describe, expect, it } from "bun:test";
import { createStandaloneAccountLookup } from "../account-lookup.ts";
import { resolveCreateAccount, resolveWriteAccount } from "../account-scope.ts";
import { createTaskStoreApp } from "../app.ts";
import type { ScopeResolver } from "../auth.ts";
import type {
  DocumentListFilters,
  DocumentScope,
  DocumentServiceLike,
} from "../document-service.ts";
import { ForbiddenError } from "../errors.ts";
import type { SessionServiceLike } from "../session-service.ts";
import type { TaskServiceLike } from "../task-service.ts";
import type { TokenServiceLike } from "../token-service.ts";

const ADMIN = "admin-token";
const AGENT = "agent-token";

interface Calls {
  register: unknown[][];
  list: [DocumentListFilters, DocumentScope][];
  patch: unknown[][];
}

function build() {
  const calls: Calls = { register: [], list: [], patch: [] };
  let listDocuments: unknown[] = [];
  const documentService: DocumentServiceLike = {
    // Mirrors DocumentService.create: resolve the account, then register.
    async create(input, scope, options) {
      const accountId = input.repo
        ? await resolveCreateAccount(
            scope.accountId,
            undefined,
            [input.repo, ...(input.repos ?? [])],
            options?.accountLookup,
          )
        : resolveWriteAccount(scope);
      return this.register(input, accountId, scope);
    },
    async register(input, accountId, scope) {
      calls.register.push([input, accountId, scope]);
      if (scope.repos !== null && !scope.repos.includes(input.repo)) {
        throw new ForbiddenError("out of scope");
      }
      return { id: "d1", ...input } as never;
    },
    async list(filters, scope) {
      calls.list.push([filters, scope]);
      return {
        documents: listDocuments as never[],
        total: listDocuments.length,
      };
    },
    async patch(id, patch, scope) {
      calls.patch.push([id, patch, scope]);
      return { id, ...patch } as never;
    },
  };
  const tokenService = {
    async validate(raw: string) {
      if (raw === AGENT) return { id: "t2", agentId: "a1" };
      return raw === ADMIN ? { id: "t1", agentId: null } : null;
    },
  } as unknown as TokenServiceLike;
  const scopeResolver: ScopeResolver = async () => ({
    repos: ["org/home"],
    accountId: "default",
  });
  const app = createTaskStoreApp({
    taskService: {} as TaskServiceLike,
    tokenService,
    sessionService: {} as SessionServiceLike,
    documentService,
    scopeResolver,
    // account-consistency-7.1: admin creates need an account.
    accountLookup: createStandaloneAccountLookup("default"),
  });
  return {
    app,
    calls,
    setListResult: (docs: unknown[]) => {
      listDocuments = docs;
    },
  };
}

const auth = (t: string) => ({
  Authorization: `Bearer ${t}`,
  "Content-Type": "application/json",
});

const BODY = {
  session: "x",
  kind: "spec",
  number: 1,
  repo: "org/home",
  path: "planning/x/SPEC-0001.md",
};

describe("/documents routes (smoke)", () => {
  it("requires auth", async () => {
    const { app } = build();
    expect((await app.request("/documents")).status).toBe(401);
  });

  it("POST registers a document", async () => {
    const { app, calls } = build();
    const res = await app.request("/documents", {
      method: "POST",
      headers: auth(ADMIN),
      body: JSON.stringify({ ...BODY, prUrl: "u", repos: ["org/a"] }),
    });
    expect(res.status).toBe(200);
    expect(calls.register).toHaveLength(1);
    expect((calls.register[0]?.[0] as { prUrl: string })?.prUrl).toBe("u");
  });

  it("POST forwards the pluginVersion/model/ranBy stamp to the service", async () => {
    const { app, calls } = build();
    const stamp = { pluginVersion: "1.2.3", model: "m", ranBy: "person" };
    const res = await app.request("/documents", {
      method: "POST",
      headers: auth(ADMIN),
      body: JSON.stringify({ ...BODY, ...stamp }),
    });
    expect(res.status).toBe(200);
    expect(calls.register[0]?.[0]).toMatchObject(stamp);
  });

  it("POST without a stamp succeeds and forwards none", async () => {
    const { app, calls } = build();
    const res = await app.request("/documents", {
      method: "POST",
      headers: auth(ADMIN),
      body: JSON.stringify(BODY),
    });
    expect(res.status).toBe(200);
    const input = calls.register[0]?.[0] as { ranBy?: unknown } | undefined;
    expect(input?.ranBy).toBeUndefined();
  });

  it("POST rejects an unknown ranBy with 400", async () => {
    const { app, calls } = build();
    const res = await app.request("/documents", {
      method: "POST",
      headers: auth(ADMIN),
      body: JSON.stringify({ ...BODY, ranBy: "robot" }),
    });
    expect(res.status).toBe(400);
    expect(calls.register).toHaveLength(0);
  });

  it("POST forwards originTaskId to the service", async () => {
    const { app, calls } = build();
    const res = await app.request("/documents", {
      method: "POST",
      headers: auth(ADMIN),
      body: JSON.stringify({ ...BODY, originTaskId: "INI-1" }),
    });
    expect(res.status).toBe(200);
    expect(calls.register[0]?.[0]).toMatchObject({ originTaskId: "INI-1" });
  });

  it("POST rejects an invalid kind with 400", async () => {
    const { app } = build();
    const res = await app.request("/documents", {
      method: "POST",
      headers: auth(ADMIN),
      body: JSON.stringify({ ...BODY, kind: "nope" }),
    });
    expect(res.status).toBe(400);
  });

  it("POST with a repo outside a scoped token's scope is 403", async () => {
    const { app } = build();
    const res = await app.request("/documents", {
      method: "POST",
      headers: auth(AGENT),
      body: JSON.stringify({ ...BODY, repo: "org/elsewhere" }),
    });
    expect(res.status).toBe(403);
  });

  it("GET passes filters to the service", async () => {
    const { app, calls } = build();
    const res = await app.request(
      "/documents?session=x&kind=spec&planned=false",
      { headers: auth(ADMIN) },
    );
    expect(res.status).toBe(200);
    expect(calls.list[0]?.[0]).toEqual({
      session: "x",
      kind: "spec",
      planned: false,
    });
  });

  it("GET with ?owner= is 400 (the owner filter was removed)", async () => {
    const { app, calls } = build();
    const res = await app.request("/documents?owner=a@x.com", {
      headers: auth(ADMIN),
    });
    expect(res.status).toBe(400);
    expect(calls.list).toHaveLength(0);
  });

  it("GET returns documents with derived prState and planned", async () => {
    const { app, setListResult } = build();
    setListResult([
      { id: "d1", kind: "spec", prState: "merged", planned: true },
      { id: "d2", kind: "plan", prState: null, planned: null },
    ]);
    const res = await app.request("/documents", { headers: auth(ADMIN) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      documents: { id: string; prState: unknown; planned: unknown }[];
    };
    expect(body.documents.map((d) => [d.id, d.prState, d.planned])).toEqual([
      ["d1", "merged", true],
      ["d2", null, null],
    ]);
  });

  it("GET with an unknown parameter is 400", async () => {
    const { app, calls } = build();
    const res = await app.request("/documents?bogus=1", {
      headers: auth(ADMIN),
    });
    expect(res.status).toBe(400);
    expect(calls.list).toHaveLength(0);
  });

  it("GET with a bad planned value is 400", async () => {
    const { app } = build();
    const res = await app.request("/documents?planned=maybe", {
      headers: auth(ADMIN),
    });
    expect(res.status).toBe(400);
  });

  it("PATCH updates a document", async () => {
    const { app, calls } = build();
    const res = await app.request("/documents/d1", {
      method: "PATCH",
      headers: auth(ADMIN),
      body: JSON.stringify({ prUrl: "u" }),
    });
    expect(res.status).toBe(200);
    expect(calls.patch[0]?.[0]).toBe("d1");
    expect(calls.patch[0]?.[1]).toEqual({ prUrl: "u" });
  });

  it("PATCH ignores the removed fields from older plugins", async () => {
    const { app, calls } = build();
    const res = await app.request("/documents/d1", {
      method: "PATCH",
      headers: auth(ADMIN),
      body: JSON.stringify({
        prUrl: "u",
        plannedAt: "yesterday",
        state: "bogus",
        owner: "o@x.com",
        commitSha: "abc",
        title: "T",
      }),
    });
    expect(res.status).toBe(200);
    expect(calls.patch[0]?.[1]).toEqual({ prUrl: "u" });
  });

  it("POST ignores the removed fields from older plugins but forwards owner", async () => {
    const { app, calls } = build();
    const res = await app.request("/documents", {
      method: "POST",
      headers: auth(ADMIN),
      body: JSON.stringify({
        ...BODY,
        owner: "o@x.com",
        state: "bogus",
        plannedAt: "x",
        commitSha: "abc",
        title: "T",
      }),
    });
    expect(res.status).toBe(200);
    const input = calls.register[0]?.[0] as Record<string, unknown>;
    expect(input.owner).toBe("o@x.com");
    for (const f of ["state", "plannedAt", "commitSha", "title"]) {
      expect(input[f]).toBeUndefined();
    }
  });
});
