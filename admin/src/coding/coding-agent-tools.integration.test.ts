/**
 * admin/src/coding/coding-agent-tools.integration.test.ts
 *
 * A newly provisioned coding agent gets the same effective tools as before the
 * hand-written tool list was removed. The agent is created through the
 * platform's real POST /agents route (createAgent() in @app-vitals/agent-admin,
 * mounted by mountPlatformApis), against a real PostgreSQL DB.
 *
 * Effective tools = enabled AgentTool rows seeded on create, union the runtime
 * FLOOR_TOOLS. The expected set is the old 11-tool list plus TodoWrite from the
 * floor. Any lost tool (Monitor included) fails this test.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { describe, expect, it } from "bun:test";
import { makeTokenCrypto } from "@app-vitals/agent-admin/auth";
import {
  mountPlatformApis,
  NoopAgentProvisioner,
  type PlatformApiDeps,
} from "@app-vitals/agent-admin/boot";
import type { PrismaClient } from "@app-vitals/agent-admin/prisma/client/client.ts";
import {
  AgentCronJobService,
  AgentEnvService,
  AgentMemberService,
  AgentPluginService,
  AgentService,
  AgentTokenService,
  createAdminPrismaClient,
} from "@app-vitals/agent-admin/services";
import { SPECIALIST_TYPE } from "@app-vitals/agent-lib/specialist-type";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import { codingSpecialtyDefaults } from "./coding-specialty-defaults.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";

/** A signed admin session, the same way the other admin API suites authenticate. */
function makeSessionCookie(): Promise<string> {
  return sign(
    {
      isAdmin: true,
      userId: "user-tools",
      email: "admin@example.com",
      name: "Admin User",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SESSION_SECRET,
    "HS256",
  );
}

/**
 * FLOOR_TOOLS from @app-vitals/agent-runtime (claude.ts), restated literally:
 * admin does not depend on agent-runtime.
 */
const FLOOR_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "TodoWrite",
  "Skill",
];

/** The effective set before the refactor: the old 11-tool list plus TodoWrite. */
const EXPECTED_EFFECTIVE_TOOLS = [
  "Agent",
  "Bash",
  "Edit",
  "Glob",
  "Grep",
  "Monitor",
  "Read",
  "Skill",
  "TodoWrite",
  "WebFetch",
  "WebSearch",
  "Write",
];

/**
 * Mirrors SpecialtyTypes.tryGetType with SHIPWRIGHT_DEFAULT_AGENT_TYPE=coding
 * (specialty-types.ts): the platform's specialist type answers for "coding".
 * SpecialtyTypes is not on a public entrypoint, so it is restated here.
 */
const CODING_TYPE_RESOLVER = {
  tryGetType: (specialty: string) =>
    specialty === SPECIALIST_TYPE.name || specialty === "coding"
      ? SPECIALIST_TYPE
      : undefined,
};

describeOrSkip(
  "coding agent creation seeds the effective tool set (integration)",
  () => {
    it("a new coding agent gets exactly the pre-refactor effective tools", async () => {
      const prisma: PrismaClient = createAdminPrismaClient(TEST_DB as string);
      try {
        const account = await prisma.account.create({
          data: { name: "Tools Test Account" },
        });

        const adminApi = {
          agentService: new AgentService(prisma),
          agentEnvService: new AgentEnvService(prisma, makeTokenCrypto()),
          agentPluginService: new AgentPluginService(prisma),
          agentTokenService: new AgentTokenService(prisma),
          agentMemberService: new AgentMemberService(prisma),
          agentCronJobService: new AgentCronJobService(
            prisma,
            undefined,
            undefined,
            codingSpecialtyDefaults,
          ),
          // Mirrors AgentToolService.add (agent-tools.ts) verbatim: that class is
          // not on a public entrypoint, and this is the only method create uses.
          agentToolService: {
            add: (agentId: string, pattern: string, client = prisma) =>
              client.agentTool.upsert({
                where: { agentId_pattern: { agentId, pattern } },
                create: { agentId, pattern, enabled: true, source: "custom" },
                update: { enabled: true, source: "custom" },
              }),
          },
          specialtyRegistry: CODING_TYPE_RESOLVER,
          specialtyDefaults: codingSpecialtyDefaults,
          sessionSecret: SESSION_SECRET,
          prisma,
          provisioner: new NoopAgentProvisioner(),
        } as unknown as PlatformApiDeps["adminApi"];

        const deps = {
          runtime: {} as never,
          accounts: {} as never,
          principals: {} as never,
          templates: {} as never,
          githubEnterprise: {} as never,
          adminApi,
        } as unknown as PlatformApiDeps;

        const root = new Hono();
        mountPlatformApis(root, deps);

        const res = await root.request("/agents", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Cookie: `admin_session=${await makeSessionCookie()}`,
          },
          body: JSON.stringify({
            name: "coding-tools-agent",
            specialty: "coding",
            accountId: account.id,
          }),
        });
        expect(res.status).toBe(200);
        const created = (await res.json()) as { id: string };

        const rows = await prisma.agentTool.findMany({
          where: { agentId: created.id },
        });
        const effective = [
          ...new Set([
            ...FLOOR_TOOLS,
            ...rows.filter((r) => r.enabled).map((r) => r.pattern),
          ]),
        ].sort();
        expect(effective).toEqual([...EXPECTED_EFFECTIVE_TOOLS].sort());
      } finally {
        await prisma.$disconnect();
      }
    });
  },
);
