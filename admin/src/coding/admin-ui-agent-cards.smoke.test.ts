/**
 * admin/src/coding/admin-ui-agent-cards.smoke.test.ts
 * Smoke tests for the coding extension's agent detail cards (GitHub
 * installations, Recent Verification Activity, Phase Methodology) rendered
 * through the platform agent page's card slots. Relocated from
 * admin-ui.smoke.test.ts (AEP-3.2).
 *
 * Uses app.request() — no real server, no real DB.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import type { CallerScope } from "@app-vitals/agent-admin/auth";
import { BadRequestError } from "@app-vitals/agent-admin/auth";
import {
  AGENT_ID,
  CRON_ID,
  MOCK_CRON,
  makeSessionCookie,
  SESSION_SECRET,
} from "@app-vitals/agent-admin/testing";
import {
  createCodingTestApp,
  makeCodingMockDeps,
} from "./admin-ui-coding.fixtures.ts";

/** Overrides so the mock agent belongs to an account (the rollup reads only the agent's own account). */
function agentInAccount(accountId = "acct-a") {
  const base = makeCodingMockDeps();
  return {
    agentService: {
      ...base.agentService,
      getDetail: async (id: string) => {
        const detail = await base.agentService.getDetail(id);
        return detail ? { ...detail, accountId } : null;
      },
    },
  };
}

describe("admin UI — authenticated pages", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("authenticated GET /admin/agents/:id renders the GitHub Installations card from the stored snapshot", async () => {
    const reads: string[] = [];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        agentGitHubInstallationsService: {
          get: async (agentId: string) => {
            reads.push(agentId);
            return {
              id: "snap-1",
              agentId,
              reportedAt: new Date(),
              installations: [
                { owner: "app-vitals", installationId: 1, state: "ok" },
                {
                  owner: "broken-org",
                  installationId: 2,
                  state: "broken",
                  lastError: "installation suspended",
                },
              ],
              repoAccess: null,
              createdAt: new Date(),
            };
          },
        },
      }),
    );
    const res = await app.request(`/admin/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("GitHub Installations");
    expect(html).toContain("1 App, 2 installations");
    expect(html).toContain(`href="/admin/agents/${AGENT_ID}/access"`);
    expect(html).not.toContain("installation suspended");
    expect(html).not.toContain("broken-org");
    expect(reads).toEqual([AGENT_ID]);
  });

  it("authenticated GET /admin/agents/:id phase methodology help mentions Codex slugs and the $ prefix", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        agentPhaseMethodologyService: {
          listAll: async () => [],
          upsert: async () => ({}) as never,
        },
      }),
    );
    const res = await app.request(`/admin/agents/${AGENT_ID}/policy`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(
      "haiku, sonnet, opus or a Codex slug such as gpt-5.5",
    );
    expect(html).toContain("a leading $ on the type is ignored");
  });

  it("authenticated GET /admin/agents/:id omits the GitHub Installations card when there is no snapshot", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        agentGitHubInstallationsService: { get: async () => null },
      }),
    );
    const res = await app.request(`/admin/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("GitHub Installations");
  });

  it("authenticated GET /admin/agents/:id renders a Recent Verification Activity rollup from recent cron-run dispatch targets", async () => {
    const rollupLimits: number[] = [];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        ...agentInAccount(),
        agentCronRunService: {
          listForAgent: async () => ({
            items: [
              {
                id: "run-1",
                cronId: CRON_ID,
                agentId: AGENT_ID,
                startedAt: new Date("2026-06-01T10:00:00Z"),
                completedAt: new Date("2026-06-01T10:00:03Z"),
                skipped: false,
                skipReason: null,
                outcome: "posted",
                error: null,
                itemType: "task",
                itemId: "WLS-2.2",
                commandVariant: null,
                sessionId: null,
                lastHeartbeatAt: null,
                baselineModel: null,
                baselineContextTokens: null,
                baselineInputTokens: null,
                baselineCacheCreationTokens: null,
                baselineCacheReadTokens: null,
                turns: null,
                toolCalls: null,
                contextFingerprint: null,
                pluginVersion: null,
                claudeCodeVersion: null,
                phaseId: null,
                phaseCron: null,
                createdAt: new Date("2026-06-01T10:00:00Z"),
                modelBreakdown: [],
                cron: MOCK_CRON,
              },
              {
                id: "run-2",
                cronId: CRON_ID,
                agentId: AGENT_ID,
                startedAt: new Date("2026-06-01T11:00:00Z"),
                completedAt: new Date("2026-06-01T11:00:03Z"),
                skipped: false,
                skipReason: null,
                outcome: "posted",
                error: null,
                itemType: "pr",
                itemId: "acme/widgets#7",
                commandVariant: null,
                sessionId: null,
                lastHeartbeatAt: null,
                baselineModel: null,
                baselineContextTokens: null,
                baselineInputTokens: null,
                baselineCacheCreationTokens: null,
                baselineCacheReadTokens: null,
                turns: null,
                toolCalls: null,
                contextFingerprint: null,
                pluginVersion: null,
                claudeCodeVersion: null,
                phaseId: null,
                phaseCron: null,
                createdAt: new Date("2026-06-01T11:00:00Z"),
                modelBreakdown: [],
                cron: MOCK_CRON,
              },
            ],
            total: 2,
            limit: 20,
            offset: 0,
          }),
          listAcrossAgents: async () => ({
            items: [],
            total: 0,
            limit: 20,
            offset: 0,
          }),
        },
        fetchTaskStorePrs: async (params: URLSearchParams) => {
          expect(params.get("repo")).toBe("acme/widgets");
          expect(params.get("prNumber")).toBe("7");
          return {
            prs: [
              {
                id: "pr-record-7",
                repo: "acme/widgets",
                prNumber: 7,
                staged: false,
                state: "open",
                reviewState: "posted",
                patchCycles: 0,
                reviewCycles: 0,
              },
            ],
            total: 1,
            limit: 50,
            offset: 0,
          };
        },
        fetchVerificationChecks: async (params: URLSearchParams) => {
          // The rollup must ask for more than the task-store's oldest-first
          // 50-row default page, or its per-checkName "latest" is stale.
          rollupLimits.push(Number(params.get("limit")));
          if (params.get("taskId") === "WLS-2.2") {
            return {
              checks: [
                {
                  id: "vc-task-1",
                  taskId: "WLS-2.2",
                  prRecordId: null,
                  repo: "acme/widgets",
                  checkName: "unit",
                  status: "ran_passed",
                  reasonCategory: null,
                  learnedFromCategory: null,
                  durationMs: 1000,
                  at: "2026-06-01T10:00:00.000Z",
                  createdAt: "2026-06-01T10:00:00.000Z",
                },
              ],
              total: 1,
              limit: 50,
              offset: 0,
            };
          }
          if (params.get("prId") === "pr-record-7") {
            return {
              checks: [
                {
                  id: "vc-pr-1",
                  taskId: null,
                  prRecordId: "pr-record-7",
                  repo: "acme/widgets",
                  checkName: "lint",
                  status: "ran_failed",
                  reasonCategory: null,
                  learnedFromCategory: null,
                  durationMs: 500,
                  at: "2026-06-01T11:00:00.000Z",
                  createdAt: "2026-06-01T11:00:00.000Z",
                },
              ],
              total: 1,
              limit: 50,
              offset: 0,
            };
          }
          return { checks: [], total: 0, limit: 50, offset: 0 };
        },
      }),
    );
    const res = await app.request(`/admin/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Recent Verification Activity");
    expect(html).toContain("unit");
    expect(html).toContain("lint");
    expect(rollupLimits.length).toBeGreaterThan(0);
    for (const limit of rollupLimits) expect(limit).toBeGreaterThan(50);
  });

  it("authenticated GET /admin/agents/:id renders per-repo and environmental-issue breakdowns from multi-repo, mixed-reasonCategory verification checks", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        ...agentInAccount(),
        agentCronRunService: {
          listForAgent: async () => ({
            items: [
              {
                id: "run-1",
                cronId: CRON_ID,
                agentId: AGENT_ID,
                startedAt: new Date("2026-06-01T10:00:00Z"),
                completedAt: new Date("2026-06-01T10:00:03Z"),
                skipped: false,
                skipReason: null,
                outcome: "posted",
                error: null,
                itemType: "task",
                itemId: "WLS-2.2",
                commandVariant: null,
                sessionId: null,
                lastHeartbeatAt: null,
                baselineModel: null,
                baselineContextTokens: null,
                baselineInputTokens: null,
                baselineCacheCreationTokens: null,
                baselineCacheReadTokens: null,
                turns: null,
                toolCalls: null,
                contextFingerprint: null,
                pluginVersion: null,
                claudeCodeVersion: null,
                phaseId: null,
                phaseCron: null,
                createdAt: new Date("2026-06-01T10:00:00Z"),
                modelBreakdown: [],
                cron: MOCK_CRON,
              },
              {
                id: "run-2",
                cronId: CRON_ID,
                agentId: AGENT_ID,
                startedAt: new Date("2026-06-01T11:00:00Z"),
                completedAt: new Date("2026-06-01T11:00:03Z"),
                skipped: false,
                skipReason: null,
                outcome: "posted",
                error: null,
                itemType: "pr",
                itemId: "acme/gadgets#7",
                commandVariant: null,
                sessionId: null,
                lastHeartbeatAt: null,
                baselineModel: null,
                baselineContextTokens: null,
                baselineInputTokens: null,
                baselineCacheCreationTokens: null,
                baselineCacheReadTokens: null,
                turns: null,
                toolCalls: null,
                contextFingerprint: null,
                pluginVersion: null,
                claudeCodeVersion: null,
                phaseId: null,
                phaseCron: null,
                createdAt: new Date("2026-06-01T11:00:00Z"),
                modelBreakdown: [],
                cron: MOCK_CRON,
              },
            ],
            total: 2,
            limit: 20,
            offset: 0,
          }),
          listAcrossAgents: async () => ({
            items: [],
            total: 0,
            limit: 20,
            offset: 0,
          }),
        },
        fetchTaskStorePrs: async (params: URLSearchParams) => {
          expect(params.get("repo")).toBe("acme/gadgets");
          expect(params.get("prNumber")).toBe("7");
          return {
            prs: [
              {
                id: "pr-record-7",
                repo: "acme/gadgets",
                prNumber: 7,
                staged: false,
                state: "open",
                reviewState: "posted",
                patchCycles: 0,
                reviewCycles: 0,
              },
            ],
            total: 1,
            limit: 50,
            offset: 0,
          };
        },
        fetchVerificationChecks: async (params: URLSearchParams) => {
          if (params.get("taskId") === "WLS-2.2") {
            return {
              checks: [
                {
                  id: "vc-task-1",
                  taskId: "WLS-2.2",
                  prRecordId: null,
                  repo: "acme/widgets",
                  checkName: "unit",
                  status: "ran_passed",
                  reasonCategory: null,
                  learnedFromCategory: null,
                  durationMs: 1000,
                  at: "2026-06-01T10:00:00.000Z",
                  createdAt: "2026-06-01T10:00:00.000Z",
                },
                {
                  id: "vc-task-2",
                  taskId: "WLS-2.2",
                  prRecordId: null,
                  repo: "acme/widgets",
                  checkName: "lint",
                  status: "skipped",
                  reasonCategory: "missing_tool",
                  learnedFromCategory: null,
                  durationMs: null,
                  at: "2026-06-01T10:05:00.000Z",
                  createdAt: "2026-06-01T10:05:00.000Z",
                },
              ],
              total: 2,
              limit: 50,
              offset: 0,
            };
          }
          if (params.get("prId") === "pr-record-7") {
            return {
              checks: [
                {
                  id: "vc-pr-1",
                  taskId: null,
                  prRecordId: "pr-record-7",
                  repo: "acme/gadgets",
                  checkName: "integration",
                  status: "ran_failed",
                  reasonCategory: null,
                  learnedFromCategory: null,
                  durationMs: 500,
                  at: "2026-06-01T11:00:00.000Z",
                  createdAt: "2026-06-01T11:00:00.000Z",
                },
                {
                  id: "vc-pr-2",
                  taskId: null,
                  prRecordId: "pr-record-7",
                  repo: "acme/gadgets",
                  checkName: "e2e",
                  status: "timed_out",
                  reasonCategory: "check_timeout",
                  learnedFromCategory: null,
                  durationMs: 600000,
                  at: "2026-06-01T11:05:00.000Z",
                  createdAt: "2026-06-01T11:05:00.000Z",
                },
              ],
              total: 2,
              limit: 50,
              offset: 0,
            };
          }
          return { checks: [], total: 0, limit: 50, offset: 0 };
        },
      }),
    );
    const res = await app.request(`/admin/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Recent Verification Activity");
    // Per-repo status breakdown: two distinct repos, so the sub-section
    // should render (it's suppressed when only one repo is represented).
    expect(html).toContain("acme/widgets");
    expect(html).toContain("acme/gadgets");
    // Environmental issues sub-section with human-readable reasonCategory
    // labels for the skipped/timed_out rows.
    expect(html).toContain("Environmental issues");
    expect(html).toContain("missing tool");
    expect(html).toContain("check timed out");
    // The ran_failed row (reasonCategory: null) must never surface inside
    // the environmental-issues sub-section.
    const envIdx = html.indexOf("Environmental issues");
    expect(envIdx).toBeGreaterThan(-1);
    const envSection = html.slice(envIdx, envIdx + 2000);
    expect(envSection).not.toContain("failed");
  });

  it("authenticated GET /admin/agents/:id renders no Recent Verification Activity card when fetchVerificationChecks is absent", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        agentCronRunService: {
          listForAgent: async () => ({
            items: [
              {
                id: "run-1",
                cronId: CRON_ID,
                agentId: AGENT_ID,
                startedAt: new Date("2026-06-01T10:00:00Z"),
                completedAt: new Date("2026-06-01T10:00:03Z"),
                skipped: false,
                skipReason: null,
                outcome: "posted",
                error: null,
                itemType: "task",
                itemId: "WLS-2.2",
                commandVariant: null,
                sessionId: null,
                lastHeartbeatAt: null,
                baselineModel: null,
                baselineContextTokens: null,
                baselineInputTokens: null,
                baselineCacheCreationTokens: null,
                baselineCacheReadTokens: null,
                turns: null,
                toolCalls: null,
                contextFingerprint: null,
                pluginVersion: null,
                claudeCodeVersion: null,
                phaseId: null,
                phaseCron: null,
                createdAt: new Date("2026-06-01T10:00:00Z"),
                modelBreakdown: [],
                cron: MOCK_CRON,
              },
            ],
            total: 1,
            limit: 20,
            offset: 0,
          }),
          listAcrossAgents: async () => ({
            items: [],
            total: 0,
            limit: 20,
            offset: 0,
          }),
        },
      }),
    );
    const res = await app.request(`/admin/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("Recent Verification Activity");
  });

  it("authenticated GET /admin/agents/:id renders the Recent Verification Activity empty state when no recent runs carry a dispatch target", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        ...agentInAccount(),
        agentCronRunService: {
          listForAgent: async () => ({
            items: [
              {
                id: "run-1",
                cronId: CRON_ID,
                agentId: AGENT_ID,
                startedAt: new Date("2026-06-01T10:00:00Z"),
                completedAt: new Date("2026-06-01T10:00:03Z"),
                skipped: false,
                skipReason: null,
                outcome: "posted",
                error: null,
                itemType: null,
                itemId: null,
                commandVariant: null,
                sessionId: null,
                lastHeartbeatAt: null,
                baselineModel: null,
                baselineContextTokens: null,
                baselineInputTokens: null,
                baselineCacheCreationTokens: null,
                baselineCacheReadTokens: null,
                turns: null,
                toolCalls: null,
                contextFingerprint: null,
                pluginVersion: null,
                claudeCodeVersion: null,
                phaseId: null,
                phaseCron: null,
                createdAt: new Date("2026-06-01T10:00:00Z"),
                modelBreakdown: [],
                cron: MOCK_CRON,
              },
            ],
            total: 1,
            limit: 20,
            offset: 0,
          }),
          listAcrossAgents: async () => ({
            items: [],
            total: 0,
            limit: 20,
            offset: 0,
          }),
        },
        fetchVerificationChecks: async () => ({
          checks: [],
          total: 0,
          limit: 50,
          offset: 0,
        }),
      }),
    );
    const res = await app.request(`/admin/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Recent Verification Activity");
    expect(html).toContain("No recent verification checks recorded");
  });
});

describe("admin UI — phase methodology panel", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("GET /admin/agents/:id renders all six phases, 'default' for unconfigured and the value for configured ones", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        agentPhaseMethodologyService: {
          listAll: async () => [
            {
              id: "pm1",
              agentId: AGENT_ID,
              phase: "review",
              subagentType: "shipwright:code-reviewer",
              rowSource: "custom",
              enabled: true,
              updatedAt: new Date("2024-01-01"),
            },
          ],
          upsert: async (
            agentId: string,
            phase: string,
            subagentType: string | null,
          ) => ({
            id: "pm1",
            agentId,
            phase,
            subagentType,
            rowSource: "custom",
            enabled: true,
            updatedAt: new Date("2024-01-01"),
          }),
        },
      }),
    );
    const res = await app.request(`/admin/agents/${AGENT_ID}/policy`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<div class="card-title">Phase Methodology</div>');
    // All six fixed phases are shown regardless of override state.
    for (const phase of [
      "prd",
      "plan-session",
      "review",
      "patch",
      "deploy",
      "dev-task",
    ]) {
      expect(html).toContain(`>${phase}<`);
    }
    // Configured phase shows its overridden value.
    expect(html).toContain("shipwright:code-reviewer");
    // Unconfigured phases show the "default" placeholder.
    expect(html).toContain(">default<");
  });

  it("GET /admin/agents/:id shows template, custom and disabled states on the methodology card", async () => {
    const row = (
      phase: string,
      subagentType: string | null,
      rowSource: "template" | "custom",
      enabled: boolean,
    ) => ({
      id: `pm-${phase}`,
      agentId: AGENT_ID,
      phase,
      subagentType,
      rowSource,
      enabled,
      updatedAt: new Date("2024-01-01"),
    });
    const app = createCodingTestApp(
      makeCodingMockDeps({
        agentPhaseMethodologyService: {
          listAll: async () => [
            row("review", "tmpl-reviewer", "template", true),
            row("patch", "own-patcher", "custom", true),
            row("deploy", "removed-deployer", "custom", false),
          ],
          upsert: async () => row("review", null, "custom", true),
        },
      }),
    );
    const res = await app.request(`/admin/agents/${AGENT_ID}/policy`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    const rowFor = (phase: string) =>
      html.split("<tr>").find((r) => r.includes(`>${phase}<`)) ?? "";
    expect(rowFor("review")).toContain("tmpl-reviewer");
    expect(rowFor("review")).toContain(">Template<");
    expect(rowFor("patch")).toContain("own-patcher");
    expect(rowFor("patch")).toContain(">Custom<");
    expect(rowFor("deploy")).toContain(">disabled<");
    expect(rowFor("deploy")).not.toContain("removed-deployer");
    expect(rowFor("prd")).not.toContain("badge");
  });

  it("GET /admin/agents/:id Phase Methodology card help text mentions the comma-separated list for review", async () => {
    const app = createCodingTestApp(makeCodingMockDeps());
    const res = await app.request(`/admin/agents/${AGENT_ID}/policy`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    const html = await res.text();
    expect(html).toContain("comma-separated list");
    expect(html).toContain("up to 5");
  });

  it("POST /admin/agents/:id/phase-methodology/:phase with a non-empty subagentType sets the override", async () => {
    const received: {
      agentId?: string;
      phase?: string;
      subagentType?: string | null;
    } = {};
    const app = createCodingTestApp(
      makeCodingMockDeps({
        agentPhaseMethodologyService: {
          listAll: async () => [],
          upsert: async (
            agentId: string,
            phase: string,
            subagentType: string | null,
          ) => {
            received.agentId = agentId;
            received.phase = phase;
            received.subagentType = subagentType;
            return {
              id: "pm1",
              agentId,
              phase,
              subagentType,
              rowSource: "custom",
              enabled: true,
              updatedAt: new Date("2024-01-01"),
            };
          },
        },
      }),
    );
    const body = new URLSearchParams({
      subagentType: "shipwright:code-reviewer",
    });
    const res = await app.request(
      `/admin/agents/${AGENT_ID}/phase-methodology/review`,
      {
        method: "POST",
        body: body.toString(),
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`/admin/agents/${AGENT_ID}`);
    expect(received).toEqual({
      agentId: AGENT_ID,
      phase: "review",
      subagentType: "shipwright:code-reviewer",
    });
  });

  it("POST /admin/agents/:id/phase-methodology/:phase with an empty subagentType clears the override", async () => {
    const received: {
      agentId?: string;
      phase?: string;
      subagentType?: string | null;
    } = {};
    const app = createCodingTestApp(
      makeCodingMockDeps({
        agentPhaseMethodologyService: {
          listAll: async () => [
            {
              id: "pm1",
              agentId: AGENT_ID,
              phase: "review",
              subagentType: "shipwright:code-reviewer",
              rowSource: "custom",
              enabled: true,
              updatedAt: new Date("2024-01-01"),
            },
          ],
          upsert: async (
            agentId: string,
            phase: string,
            subagentType: string | null,
          ) => {
            received.agentId = agentId;
            received.phase = phase;
            received.subagentType = subagentType;
            return {
              id: "pm1",
              agentId,
              phase,
              subagentType,
              rowSource: "custom",
              enabled: true,
              updatedAt: new Date("2024-01-01"),
            };
          },
        },
      }),
    );
    const body = new URLSearchParams({ subagentType: "" });
    const res = await app.request(
      `/admin/agents/${AGENT_ID}/phase-methodology/review`,
      {
        method: "POST",
        body: body.toString(),
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`/admin/agents/${AGENT_ID}`);
    expect(received).toEqual({
      agentId: AGENT_ID,
      phase: "review",
      subagentType: null,
    });
  });

  it("POST /admin/agents/:id/phase-methodology/:phase with an invalid phase is rejected without calling upsert", async () => {
    let upsertCalled = false;
    const app = createCodingTestApp(
      makeCodingMockDeps({
        agentPhaseMethodologyService: {
          listAll: async () => [],
          upsert: async (
            agentId: string,
            phase: string,
            subagentType: string | null,
          ) => {
            upsertCalled = true;
            return {
              id: "pm1",
              agentId,
              phase,
              subagentType,
              rowSource: "custom",
              enabled: true,
              updatedAt: new Date("2024-01-01"),
            };
          },
        },
      }),
    );
    const body = new URLSearchParams({ subagentType: "some-value" });
    const res = await app.request(
      `/admin/agents/${AGENT_ID}/phase-methodology/not-a-real-phase`,
      {
        method: "POST",
        body: body.toString(),
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(
      `/admin/agents/${AGENT_ID}/policy?error=invalid_phase`,
    );
    expect(upsertCalled).toBe(false);
  });

  it("a rejected save redirects with the message, the page shows it, and the stored value is unchanged", async () => {
    const stored = new Map<string, string | null>([["review", "stored-type"]]);
    const app = createCodingTestApp(
      makeCodingMockDeps({
        agentPhaseMethodologyService: {
          listAll: async () =>
            [...stored].map(([phase, subagentType]) => ({
              id: "pm1",
              agentId: AGENT_ID,
              phase,
              subagentType,
              rowSource: "custom",
              enabled: true,
              updatedAt: new Date("2024-01-01"),
            })),
          upsert: async () => {
            throw new BadRequestError(
              "Unknown model 'gpt' for the review phase",
            );
          },
        },
      }),
    );
    const headers = { Cookie: `admin_session=${cookie}` };
    const post = await app.request(
      `/admin/agents/${AGENT_ID}/phase-methodology/review`,
      {
        method: "POST",
        body: new URLSearchParams({ subagentType: "a@gpt" }).toString(),
        headers: {
          ...headers,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      },
    );
    expect(post.status).toBe(302);
    const location = post.headers.get("Location") ?? "";
    expect(location).toContain(`/admin/agents/${AGENT_ID}/policy?error=`);

    const page = await app.request(location, { headers });
    const html = await page.text();
    expect(html).toContain("Unknown model &#39;gpt&#39; for the review phase");
    expect(html).toContain("stored-type");
    expect(html).not.toContain("a@gpt");
  });
});

// ─── phase-methodology POST: members, owner or platform admin ────────────────────

describe("POST /admin/agents/:id/phase-methodology/:phase — access", () => {
  const AGENT_ACCOUNT = "acct-a";

  /** Renders the POST for a caller with the given scope and returns the response plus the phases upserted. */
  async function postAs(
    email: string,
    isAdmin: boolean,
    scope: CallerScope,
    resolver: (email: string, isAdmin: boolean) => Promise<CallerScope> = async () =>
      scope,
  ): Promise<{ status: number; upserted: string[] }> {
    const upserted: string[] = [];
    const base = makeCodingMockDeps();
    const app = createCodingTestApp(
      makeCodingMockDeps({
        callerScopeResolver: resolver,
        agentService: {
          ...base.agentService,
          getDetail: async (id: string) => {
            const detail = await base.agentService.getDetail(id);
            return detail ? { ...detail, accountId: AGENT_ACCOUNT } : null;
          },
        },
        agentPhaseMethodologyService: {
          listAll: async () => [],
          upsert: async (_agentId: string, phase: string) => {
            upserted.push(phase);
            return {
              id: "pm1",
              agentId: AGENT_ID,
              phase,
              subagentType: "shipwright:code-reviewer",
              rowSource: "custom",
              enabled: true,
              updatedAt: new Date("2024-01-01"),
            };
          },
        },
      }),
    );
    const cookie = await makeSessionCookie(
      SESSION_SECRET,
      `google-sub-${email}`,
      email,
      isAdmin,
    );
    const res = await app.request(
      `/admin/agents/${AGENT_ID}/phase-methodology/review`,
      {
        method: "POST",
        body: new URLSearchParams({
          subagentType: "shipwright:code-reviewer",
        }).toString(),
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `admin_session=${cookie}`,
        },
      },
    );
    return { status: res.status, upserted };
  }

  it("a member of the agent succeeds", async () => {
    const result = await postAs("member@example.com", false, {
      kind: "scoped",
      accountId: AGENT_ACCOUNT,
      agentIds: [AGENT_ID],
      role: "member",
    });
    expect(result.status).toBe(302);
    expect(result.upserted).toEqual(["review"]);
  });

  it("a member of a different agent in the account gets 403 and nothing is written", async () => {
    const result = await postAs("non-member@example.com", false, {
      kind: "scoped",
      accountId: AGENT_ACCOUNT,
      agentIds: ["some-other-agent"],
      role: "member",
    });
    expect(result.status).toBe(403);
    expect(result.upserted).toEqual([]);
  });

  it("the owner of the agent's account succeeds", async () => {
    const result = await postAs("owner@example.com", false, {
      kind: "scoped",
      accountId: AGENT_ACCOUNT,
      agentIds: [AGENT_ID],
      role: "owner",
    });
    expect(result.status).toBe(302);
    expect(result.upserted).toEqual(["review"]);
  });

  it("the owner of a different account gets 403", async () => {
    const result = await postAs("other-owner@example.com", false, {
      kind: "scoped",
      accountId: "acct-b",
      agentIds: [AGENT_ID],
      role: "owner",
    });
    expect(result.status).toBe(403);
    expect(result.upserted).toEqual([]);
  });

  it("a platform admin succeeds", async () => {
    const result = await postAs("admin@example.com", true, { kind: "all" });
    expect(result.status).toBe(302);
    expect(result.upserted).toEqual(["review"]);
  });

  it("a platform admin succeeds when the resolver depends on isAdmin being forwarded", async () => {
    const nonManager: CallerScope = {
      kind: "scoped",
      accountId: "acct-other",
      agentIds: [],
      role: "member",
    };
    const resolver = async (_email: string, isAdmin: boolean) =>
      isAdmin ? ({ kind: "all" } as CallerScope) : nonManager;
    const result = await postAs(
      "admin@example.com",
      true,
      nonManager,
      resolver,
    );
    expect(result.status).toBe(302);
    expect(result.upserted).toEqual(["review"]);
  });
});
