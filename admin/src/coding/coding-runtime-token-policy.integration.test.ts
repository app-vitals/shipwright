/**
 * admin/src/coding/coding-runtime-token-policy.integration.test.ts
 * The runtime's coding calls with a real runtime-kind token (minted through
 * AgentTokenService) against the coding API in `enforce` mode, on a real
 * PostgreSQL DB. Requires DATABASE_URL_ADMIN_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createToolsTokenGuard } from "@app-vitals/agent-admin/auth";
import type { PrismaClient } from "@app-vitals/agent-admin/prisma/client/client.ts";
import {
  AgentMemberService,
  AgentService,
  AgentTokenService,
  createAdminPrismaClient,
} from "@app-vitals/agent-admin/services";
import { Hono } from "hono";
import { AgentPhaseMethodologyService } from "./agent-phase-methodology.ts";
import { AgentWorkQueueService } from "./agent-work-queue.ts";
import { createCodingAdminApiApp } from "./agents-api-coding.ts";
import {
  CODING_RUNTIME_TOKEN_POLICY,
  CODING_TOOLS_TOKEN_POLICY,
} from "./coding-admin-extension.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip(
  "coding runtime-token policy, enforce mode (integration)",
  () => {
    let prisma: PrismaClient;
    let agentId: string;
    let headers: Record<string, string>;
    let root: Hono;
    const saved = process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;

    beforeEach(async () => {
      process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = "enforce";
      prisma = createAdminPrismaClient(TEST_DB as string);
      await prisma.agentWorkQueueSnapshot.deleteMany();
      await prisma.agentPhaseMethodology.deleteMany();
      await prisma.agentToken.deleteMany();
      await prisma.agentMember.deleteMany();
      await prisma.agent.deleteMany();
      agentId = (
        await prisma.agent.create({
          data: {
            name: "Runtime Agent",
            account: { create: { name: "Acct" } },
          },
        })
      ).id;
      const agentTokenService = new AgentTokenService(prisma);
      const { rawToken } = await agentTokenService.create(
        agentId,
        "runtime",
        "runtime",
      );
      headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawToken}`,
      };
      root = new Hono();
      root.use(
        "/agents/*",
        createToolsTokenGuard({
          agentTokenService,
          extensionRules: CODING_TOOLS_TOKEN_POLICY,
          runtimeRules: CODING_RUNTIME_TOKEN_POLICY,
        }),
      );
      root.route(
        "/",
        createCodingAdminApiApp({
          agentService: new AgentService(prisma),
          agentPhaseMethodologyService: new AgentPhaseMethodologyService(
            prisma,
          ),
          agentWorkQueueService: new AgentWorkQueueService(prisma),
          agentTokenService,
          agentMemberService: new AgentMemberService(prisma),
          sessionSecret: "test-admin-session-secret-32-bytes!",
        }),
      );
    });

    afterEach(async () => {
      if (saved === undefined)
        delete process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE;
      else process.env.SHIPWRIGHT_RUNTIME_TOKEN_POLICY_MODE = saved;
      await prisma.$disconnect();
    });

    it("the runtime's work-queue POST is accepted and stored", async () => {
      const res = await root.request(`/agents/${agentId}/work-queue`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          computedAt: "2026-01-01T00:00:00.000Z",
          items: [],
        }),
      });
      expect(res.status).toBe(200);
      expect(await prisma.agentWorkQueueSnapshot.count()).toBe(1);
    });

    it("the investigate-stuck work-queue GET reads the stored snapshot", async () => {
      const post = await root.request(`/agents/${agentId}/work-queue`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          computedAt: "2026-01-01T00:00:00.000Z",
          items: [],
        }),
      });
      expect(post.status).toBe(200);
      const res = await root.request(`/agents/${agentId}/work-queue`, {
        method: "GET",
        headers,
      });
      expect(res.status).toBe(200);
    });

    it("every other coding route is refused for the runtime token", async () => {
      const calls: [string, string][] = [
        ["GET", `/agents/${agentId}/phase-methodology`],
        ["PUT", `/agents/${agentId}/phase-methodology/review`],
        ["DELETE", `/agents/${agentId}/phase-methodology/review`],
        ["GET", `/agents/${agentId}/dev-task-adherence`],
        ["GET", "/agents/all/cron-runs/dev-task-adherence"],
        ["GET", "/agents/all/cron-runs/adherence-summary"],
        ["GET", "/agents/all/cron-runs/adherence-trend"],
        ["GET", "/agents/all/cron-runs/adherence-skipped"],
        ["GET", "/agents/all/cron-runs/adherence-runs?itemId=T-1"],
        ["GET", "/agents/all/cron-runs/adherence-compare"],
        ["GET", "/agents/all/cron-runs/summary"],
      ];
      for (const [method, path] of calls) {
        const res = await root.request(path, { method, headers });
        expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 403`);
      }
    });
  },
);
