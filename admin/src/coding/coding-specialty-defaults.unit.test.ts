/**
 * admin/src/coding/coding-specialty-defaults.unit.test.ts
 * Golden pins for the coding extension's specialtyDefaults() hook. The
 * defaults are the source of truth for the coding agent's system crons, tools
 * and plugins (specialties/coding/manifest.yaml was retired in CET-4.2), so the
 * expected values are hardcoded here rather than derived from them.
 */

import { describe, expect, it } from "bun:test";
import { AgentCronJobService } from "@app-vitals/agent-admin/services";
import { SPECIALIST_TYPE } from "@app-vitals/agent-lib/specialist-type";
import { codingAdminExtension } from "./coding-admin-extension.ts";
import {
  CODING_SPECIALTY_DEFAULTS,
  codingSpecialtyDefaults,
} from "./coding-specialty-defaults.ts";

describe("coding specialtyDefaults hook", () => {
  const defaults = codingAdminExtension.specialtyDefaults?.("coding");
  const crons = defaults?.crons ?? [];
  const byName = (name: string) => crons.find((c) => c.name === name);

  it("is wired on the coding extension", () => {
    expect(defaults).toBe(CODING_SPECIALTY_DEFAULTS);
  });

  it("returns exactly the 9 system crons, by name and in order", () => {
    expect(crons.map((c) => c.name)).toEqual([
      "shipwright-plan",
      "shipwright-dev-task",
      "shipwright-patch",
      "shipwright-review",
      "shipwright-merge",
      "shipwright-command",
      "shipwright-loop",
      "learn-dream",
      "leak-patrol",
    ]);
  });

  it("every cron is silent and every parentCron names another cron in the list", () => {
    const names = new Set(crons.map((c) => c.name));
    for (const cron of crons) {
      expect(cron.silent).toBe(true);
      if (cron.parentCron) expect(names.has(cron.parentCron)).toBe(true);
    }
  });

  it("the pipeline phases are children of shipwright-loop", () => {
    for (const name of [
      "shipwright-plan",
      "shipwright-dev-task",
      "shipwright-patch",
      "shipwright-review",
      "shipwright-merge",
      "shipwright-command",
    ]) {
      expect(byName(name)?.parentCron).toBe("shipwright-loop");
    }
    expect(byName("shipwright-loop")?.parentCron).toBeUndefined();
  });

  it("shipwright-plan runs /shipwright:plan-session and ships disabled", () => {
    expect(byName("shipwright-plan")?.prompt).toBe("/shipwright:plan-session");
    expect(byName("shipwright-plan")?.enabled).toBe(false);
  });

  it("shipwright-merge runs /shipwright:merge and ships disabled", () => {
    expect(byName("shipwright-merge")?.prompt).toBe("/shipwright:merge");
    expect(byName("shipwright-merge")?.enabled).toBe(false);
  });

  it("shipwright-command runs /shipwright:dev-command and ships enabled", () => {
    expect(byName("shipwright-command")?.prompt).toBe(
      "/shipwright:dev-command",
    );
    expect(byName("shipwright-command")?.enabled).toBe(true);
  });

  it("only the dev-task, patch, review and command crons ship enabled", () => {
    expect(crons.filter((c) => c.enabled !== false).map((c) => c.name)).toEqual(
      [
        "shipwright-dev-task",
        "shipwright-patch",
        "shipwright-review",
        "shipwright-command",
      ],
    );
  });

  it("no longer seeds the four retired patrol crons", () => {
    const names = crons.map((c) => c.name);
    for (const n of ["entropy", "error", "security", "consolidation"]) {
      expect(names).not.toContain(`${n}-patrol-maintenance`);
    }
    expect(names).toContain("learn-dream");
  });

  it("seeds leak-patrol after learn-dream, daily, disabled, silent", () => {
    const leak = byName("leak-patrol");
    expect(leak?.schedule).toBe("0 2 * * *");
    expect(leak?.prompt).toBe("/shipwright:leak-scan --cron leak-patrol");
    expect(leak?.silent).toBe(true);
    expect(leak?.enabled).toBe(false);
    expect(leak?.help?.docsHref).toContain("#leak-patrol");
  });

  it("no cron references the removed prompt-audit system", () => {
    expect(crons.map((c) => c.name)).not.toContain("prompt-audit-maintenance");
    for (const cron of crons) {
      expect(cron.prompt).not.toContain("prompt-scan");
      expect(cron.prompt).not.toContain("prompt-fix");
      expect(cron.preCheck ?? "").not.toContain("prompt-audit");
    }
  });

  it("takes its tools from the platform specialist type, not a hand-written list", () => {
    expect(defaults?.tools).toBe(SPECIALIST_TYPE.tools);
  });

  it("platform tools plus the runtime floor cover the old effective tool set and Monitor", () => {
    // FLOOR_TOOLS (@app-vitals/agent-runtime claude.ts) is restated literally:
    // admin does not depend on agent-runtime. Effective tools are the floor
    // union the AgentTool rows, so the old set plus TodoWrite must survive.
    const floor = [
      "Read",
      "Write",
      "Edit",
      "Glob",
      "Grep",
      "TodoWrite",
      "Skill",
    ];
    const effective = new Set([...floor, ...(defaults?.tools ?? [])]);
    expect([...effective].sort()).toEqual(
      [
        "Read",
        "Write",
        "Edit",
        "Glob",
        "Grep",
        "Bash",
        "WebSearch",
        "WebFetch",
        "Skill",
        "Agent",
        "Monitor",
        "TodoWrite",
      ].sort(),
    );
  });

  it("returns the shipwright plugin", () => {
    expect(defaults?.plugins).toEqual(["shipwright"]);
  });

  it("returns nothing for other specialties", () => {
    expect(codingSpecialtyDefaults("specialist")).toBeUndefined();
  });

  it("does not ship a shipwright-deploy cron (MPD-3.2)", () => {
    expect(byName("shipwright-deploy")).toBeUndefined();
    expect(crons.some((c) => c.prompt.includes("/shipwright:deploy"))).toBe(
      false,
    );
  });

  it("reconcileSystemCrons() deletes an existing shipwright-deploy child row (MPD-3.2)", async () => {
    // Minimal in-memory prisma double: one system loop row plus a stale
    // shipwright-deploy child row; reconcile must delete the latter only.
    const rows = [
      { id: "loop-1", name: "shipwright-loop", parentCronId: null },
      { id: "deploy-1", name: "shipwright-deploy", parentCronId: "loop-1" },
    ];
    const deletedIds: string[] = [];
    const tx = {
      agentCronJob: {
        update: async () => ({}),
        updateMany: async () => ({ count: 0 }),
        create: async ({ data }: { data: { name: string } }) => ({
          id: `new-${data.name}`,
        }),
        deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
          deletedIds.push(...where.id.in);
          return { count: where.id.in.length };
        },
      },
    };
    const prisma = {
      agent: { findUnique: async () => ({ specialty: "coding" }) },
      agentCronJob: { findMany: async () => rows },
      $transaction: async (cb: (t: typeof tx) => Promise<void>) => cb(tx),
    };
    const service = new AgentCronJobService(
      // biome-ignore lint/suspicious/noExplicitAny: partial prisma double
      prisma as any,
      undefined,
      undefined,
      codingSpecialtyDefaults,
    );

    const result = await service.reconcileSystemCrons("agent-1");

    expect(deletedIds).toEqual(["deploy-1"]);
    expect(result.deleted).toBe(1);
  });
});
