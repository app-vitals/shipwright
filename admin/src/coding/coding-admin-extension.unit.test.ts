import { describe, expect, it } from "bun:test";
import { toolsTokenDecision } from "@app-vitals/agent-admin/auth";
import {
  type AdminExtensionContext,
  collectOpenApiContributions,
  collectServiceIntegrations,
  resolveAdminExtensions,
} from "@app-vitals/agent-admin/boot";
import {
  CODING_HEADER_LOGO_URL,
  CODING_PWA_ASSETS_DIR,
  CODING_RUNTIME_TOKEN_POLICY,
  CODING_TOOLS_TOKEN_POLICY,
  codingAdminExtension,
  taskStoreFetchers,
  taskStoreServiceIntegration,
} from "./coding-admin-extension.ts";
import {
  HttpTaskStoreProvisioningClient,
  NoopTaskStoreProvisioningClient,
} from "./coding-task-store-provisioning-client.ts";

const ctx = {
  env: {},
  prisma: {},
  services: {},
} as unknown as AdminExtensionContext;

describe("codingAdminExtension toolsTokenPolicy", () => {
  it("is contributed through the extension hook", () => {
    const resolved = resolveAdminExtensions([codingAdminExtension], ctx);
    expect(resolved.toolsTokenPolicy).toEqual([...CODING_TOOLS_TOKEN_POLICY]);
  });

  it("declares exactly the expected decisions", () => {
    const table = CODING_TOOLS_TOKEN_POLICY.map(
      (r) => `${r.method} ${r.path} ${r.decision}`,
    ).sort();
    expect(table).toEqual(
      [
        "DELETE /agents/{id}/phase-methodology/{phase} deny",
        "PUT /agents/{id}/phase-methodology/{phase} deny",
        "POST /agents/{id}/work-queue deny",
        "GET /agents/{id}/phase-methodology allow",
        "GET /agents/{id}/work-queue allow",
        "GET /agents/{id}/dev-task-adherence allow",
        "GET /agents/all/cron-runs/dev-task-adherence deny",
        "GET /agents/all/cron-runs/adherence-summary deny",
        "GET /agents/all/cron-runs/adherence-trend deny",
        "GET /agents/all/cron-runs/adherence-skipped deny",
        "GET /agents/all/cron-runs/adherence-runs deny",
        "GET /agents/all/cron-runs/adherence-compare deny",
        "GET /agents/all/cron-runs/summary deny",
      ].sort(),
    );
  });

  it("denies the writes and allows the reads for tools tokens", () => {
    const d = (m: string, p: string) =>
      toolsTokenDecision(m, p, CODING_TOOLS_TOKEN_POLICY);
    expect(d("PUT", "/agents/a1/phase-methodology/review")).toBe("deny");
    expect(d("POST", "/agents/a1/work-queue")).toBe("deny");
    expect(d("GET", "/agents/a1/phase-methodology")).toBe("allow");
    expect(d("GET", "/agents/a1/work-queue")).toBe("allow");
    expect(d("GET", "/agents/a1/dev-task-adherence")).toBe("allow");
  });

  it("explicitly denies the admin-only fleet adherence route", () => {
    const rule = CODING_TOOLS_TOKEN_POLICY.find(
      (r) => r.path === "/agents/all/cron-runs/dev-task-adherence",
    );
    expect(rule).toMatchObject({ method: "GET", decision: "deny" });
    expect(rule?.note).toBeTruthy();
    expect(
      toolsTokenDecision(
        "GET",
        "/agents/all/cron-runs/dev-task-adherence",
        CODING_TOOLS_TOKEN_POLICY,
      ),
    ).toBe("deny");
  });
});

describe("codingAdminExtension runtimeTokenPolicy", () => {
  it("is contributed through the extension hook", () => {
    const resolved = resolveAdminExtensions([codingAdminExtension], ctx);
    expect(resolved.runtimeTokenPolicy).toEqual([
      ...CODING_RUNTIME_TOKEN_POLICY,
    ]);
  });

  it("declares exactly the coding routes the runtime calls", () => {
    expect(
      CODING_RUNTIME_TOKEN_POLICY.map((r) => `${r.method} ${r.path}`),
    ).toEqual(["POST /agents/{id}/work-queue", "GET /agents/{id}/work-queue"]);
  });

  it("leaves the tools-token declarations unchanged", () => {
    expect(CODING_TOOLS_TOKEN_POLICY).toHaveLength(13);
  });
});

describe("codingAdminExtension", () => {
  it("supplies one shared phase-methodology service for the runtime API and every surface", () => {
    const resolved = resolveAdminExtensions([codingAdminExtension], ctx);
    expect(resolved.agentPhaseMethodologyService).toBeDefined();
    expect(
      resolveAdminExtensions([codingAdminExtension], ctx)
        .agentPhaseMethodologyService,
    ).toBe(resolved.agentPhaseMethodologyService);
  });

  it("supplies no phase-methodology service without the extension", () => {
    expect(
      resolveAdminExtensions([], ctx).agentPhaseMethodologyService,
    ).toBeUndefined();
  });

  it("contributes the coding agent type", () => {
    expect(codingAdminExtension.agentTypes?.()).toEqual([
      { name: "coding", displayName: "Coding Agent" },
    ]);
  });

  it("is named coding", () => {
    expect(codingAdminExtension.name).toBe("coding");
  });

  it("contributes its agent detail cards in page order: two header cards, then Phase Methodology in the Configuration group", () => {
    const { agentDetailCards } = resolveAdminExtensions(
      [codingAdminExtension],
      ctx,
    );
    expect(
      agentDetailCards.map((card) => [card.name, card.placement ?? "header"]),
    ).toEqual([
      ["verification-activity", "header"],
      ["github-installations", "header"],
      ["phase-methodology", "policy"],
    ]);
  });

  it("mounts its own API routes and contributes them to the admin OpenAPI document", () => {
    const resolved = resolveAdminExtensions([codingAdminExtension], ctx);
    expect(resolved.apiRoutes.map((route) => route.path)).toEqual(["/"]);
    const { paths, placeAfter } = collectOpenApiContributions([
      codingAdminExtension,
    ]);
    expect(Object.keys(paths).sort()).toEqual([
      "/agents/all/cron-runs/adherence-compare",
      "/agents/all/cron-runs/adherence-runs",
      "/agents/all/cron-runs/adherence-skipped",
      "/agents/all/cron-runs/adherence-summary",
      "/agents/all/cron-runs/adherence-trend",
      "/agents/all/cron-runs/dev-task-adherence",
      "/agents/all/cron-runs/summary",
      "/agents/{id}/dev-task-adherence",
      "/agents/{id}/phase-methodology",
      "/agents/{id}/phase-methodology/{phase}",
      "/agents/{id}/work-queue",
    ]);
    // Every contributed path has a placement, so the composed document keeps
    // the pre-split path order.
    expect(Object.keys(placeAfter?.paths ?? {}).sort()).toEqual(
      Object.keys(paths).sort(),
    );
  });

  it("mounts its own admin UI routes and contributes its agent detail error messages", () => {
    const resolved = resolveAdminExtensions([codingAdminExtension], {
      ...ctx,
      env: {
        SHIPWRIGHT_TASK_STORE_URL: "http://task-store.svc:3002",
        SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "admin",
      },
    } as unknown as AdminExtensionContext);
    expect(resolved.adminUiRoutes.map((route) => route.path)).toEqual(["/"]);
    expect(resolved.uiDeps).toEqual({
      agentDetailErrorMessages: {
        invalid_phase: "Invalid pipeline phase.",
        phase_save_failed: "Could not save the phase methodology.",
      },
      queueActivityLinks: true,
      pwaAssetsDir: CODING_PWA_ASSETS_DIR,
      headerLogoUrl: CODING_HEADER_LOGO_URL,
      accountCookieName: "shipwright_account",
    });
  });

  it("builds the task-store fetchers for its UI routes and cards only when the task-store is configured", () => {
    expect(taskStoreFetchers({})).toEqual({});
    expect(
      taskStoreFetchers({
        SHIPWRIGHT_TASK_STORE_URL: "http://task-store.svc:3002",
      }),
    ).toEqual({});
    const configured = taskStoreFetchers({
      SHIPWRIGHT_TASK_STORE_URL: "http://task-store.svc:3002",
      SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "admin",
    });
    expect(typeof configured.fetchTaskStoreSessions).toBe("function");
    expect(typeof configured.fetchTaskStoreTasks).toBe("function");
  });

  it("registers no session alert pass, even with push and the task-store configured", () => {
    const passes = resolveAdminExtensions([codingAdminExtension], {
      prisma: {},
      adminAllowedEmails: [],
      services: {},
      env: {
        SHIPWRIGHT_TASK_STORE_URL: "http://task-store.svc:3002",
        SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "admin",
      },
      push: { service: {}, maxDetail: "title" },
    } as unknown as AdminExtensionContext).backgroundPasses;

    expect(passes.map((pass) => pass.name)).toEqual(["system-cron-scheduler"]);
    expect(passes.map((pass) => pass.name)).not.toContain(
      "session alert sweeper",
    );
  });

  it("starts the system-cron scheduler (60s) with the task-store alone, lookup App optional", async () => {
    const env = {
      SHIPWRIGHT_TASK_STORE_URL: "http://task-store.svc:3002",
      SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "admin",
    };
    let listed = 0;
    const githubLookup = {
      listRepositories: async () => {
        listed++;
        return { configured: false, repos: [] };
      },
    };
    const passes = (extra: Record<string, unknown>) =>
      resolveAdminExtensions([codingAdminExtension], {
        prisma: {},
        adminAllowedEmails: [],
        ...extra,
      } as unknown as AdminExtensionContext).backgroundPasses;

    expect(passes({ env: {}, services: { githubLookup } })).toEqual([]);
    expect(passes({ env, services: {} })[0]?.name).toBe(
      "system-cron-scheduler",
    );
    const [pass] = passes({ env, services: { githubLookup } });
    expect(pass).toMatchObject({
      name: "system-cron-scheduler",
      logPrefix: "[system-cron-scheduler]",
      intervalMs: 60_000,
    });
    expect(listed).toBe(0);
  });

  it("registers the task-store service integration", () => {
    const env = {
      SHIPWRIGHT_TASK_STORE_URL: "http://task-store.svc:3002",
      SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "admin",
    };
    const integrations = collectServiceIntegrations(
      [codingAdminExtension],
      env,
    );
    expect(integrations.map((i) => i.name)).toEqual(["task-store"]);
    const [ts] = integrations;
    expect(ts).toMatchObject({
      tokenEnv: "SHIPWRIGHT_TASK_STORE_TOKEN",
      urlEnv: "SHIPWRIGHT_TASK_STORE_URL",
      secretKey: "task-store-token",
      url: "http://task-store.svc:3002",
    });
  });
});

describe("taskStoreServiceIntegration", () => {
  it("has no url when the URL or admin token is missing, but still lists/revokes as a no-op", async () => {
    for (const env of [
      {},
      { SHIPWRIGHT_TASK_STORE_URL: "http://t" },
      { SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "x" },
    ]) {
      const ts = taskStoreServiceIntegration(env);
      expect(ts.url).toBeUndefined();
      expect(await ts.listTokensForAgent("a")).toEqual([]);
      expect(await ts.mintToken("l", "a")).toEqual({ id: "", rawToken: "" });
    }
  });

  it("delegates to the HTTP client when fully configured", async () => {
    const calls: string[] = [];
    const orig = HttpTaskStoreProvisioningClient.prototype.listTokensForAgent;
    HttpTaskStoreProvisioningClient.prototype.listTokensForAgent = async (
      agentId: string,
    ) => {
      calls.push(agentId);
      return [{ id: "t1" }];
    };
    try {
      const ts = taskStoreServiceIntegration({
        SHIPWRIGHT_TASK_STORE_URL: "http://t",
        SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "x",
      });
      expect(await ts.listTokensForAgent("agent-9")).toEqual([{ id: "t1" }]);
      expect(calls).toEqual(["agent-9"]);
    } finally {
      HttpTaskStoreProvisioningClient.prototype.listTokensForAgent = orig;
    }
    expect(NoopTaskStoreProvisioningClient).toBeDefined();
  });
});

describe("codingAdminExtension open-work port (GHE-3.6)", () => {
  it("supplies the open-work seam when the task-store is configured", () => {
    const configured = {
      ...ctx,
      env: {
        SHIPWRIGHT_TASK_STORE_URL: "http://task-store.test",
        SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "admin-token",
      },
    } as unknown as AdminExtensionContext;
    const { openWork } = resolveAdminExtensions(
      [codingAdminExtension],
      configured,
    );
    expect(typeof openWork?.listOpenWork).toBe("function");
    expect(typeof openWork?.blockOpenWork).toBe("function");
  });

  it("supplies no open-work port without a task-store configuration, or without the extension", () => {
    expect(
      resolveAdminExtensions([codingAdminExtension], ctx).openWork,
    ).toBeUndefined();
    expect(resolveAdminExtensions([], ctx).openWork).toBeUndefined();
  });
});

describe("codingAdminExtension toolbarSlot (account selector)", () => {
  const withAccounts = (list: () => Promise<{ id: string; name: string }[]>) =>
    ({
      env: {},
      prisma: {},
      services: { accountService: { list } },
    }) as unknown as AdminExtensionContext;

  it("gives platform admins the account selector", async () => {
    const slot = codingAdminExtension.toolbarSlot?.(
      withAccounts(async () => [{ id: "a1", name: "Acme" }]),
    );
    const html = await slot?.({ email: "a@x.io", isAdmin: true });
    expect(html).toContain('data-testid="account-selector"');
    expect(html).toContain('<option value="a1">Acme</option>');
  });

  it("renders nothing for non-admins", async () => {
    const slot = codingAdminExtension.toolbarSlot?.(
      withAccounts(async () => [{ id: "a1", name: "Acme" }]),
    );
    expect(await slot?.({ email: "m@x.io", isAdmin: false })).toBeUndefined();
  });

  it("renders nothing when the account lookup fails", async () => {
    const slot = codingAdminExtension.toolbarSlot?.(
      withAccounts(async () => {
        throw new Error("db down");
      }),
    );
    expect(await slot?.({ email: "a@x.io", isAdmin: true })).toBeUndefined();
  });

  it("is registered through resolveAdminExtensions", () => {
    const resolved = resolveAdminExtensions([codingAdminExtension], ctx);
    expect(resolved.toolbarSlot).toBeDefined();
  });
});
