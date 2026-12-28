/**
 * admin/src/coding/openapi-schemas-coding.ts
 * Zod/OpenAPI schemas for the coding extension's admin API routes (phase
 * methodology overrides, work-queue snapshots), moved out of
 * openapi-schemas.ts (AEP-3.2). Component names are unchanged, so the
 * generated admin/openapi.json is too.
 */

import { AGENT_PHASES } from "@app-vitals/agent-admin/openapi";
import { z } from "@hono/zod-openapi";

// ─── AgentPhaseMethodology ──────────────────────────────────────────────────────

export const AgentPhaseMethodologySchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
    phase: z.enum(AGENT_PHASES).openapi({ example: "review" }),
    subagentType: z
      .string()
      .nullable()
      .openapi({ example: "shipwright:code-reviewer" }),
    rowSource: z.enum(["template", "custom"]).openapi({
      example: "custom",
      description:
        "`template` rows follow the agent template; `custom` rows are the agent's own (and tombstones).",
    }),
    enabled: z.boolean().openapi({
      example: true,
      description:
        "false marks a tombstone: a removed template row that reconciles must not re-add.",
    }),
    updatedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  })
  .openapi("AgentPhaseMethodology");

export type AgentPhaseMethodology = z.infer<typeof AgentPhaseMethodologySchema>;

export const PutAgentPhaseMethodologyBodySchema = z
  .object({
    subagentType: z.string().min(1).nullable().openapi({
      example: "shipwright:code-reviewer",
      description:
        "Subagent type for the phase, or null to clear. For the `review` phase only: a comma-separated list of up to 5 entries (trimmed, de-duplicated, no empty entries), each `subagent_type` or `subagent_type@model` with model `haiku`, `sonnet` or `opus`; other phases accept a single plain value with no `@model`.",
    }),
  })
  .openapi("PutAgentPhaseMethodologyBody");

export const PhaseParamSchema = z.object({
  id: z.string().openapi({ example: "clx1234567890" }),
  phase: z.enum(AGENT_PHASES).openapi({ example: "review" }),
});

// ─── AgentWorkQueueSnapshot ───────────────────────────────────────────────────

/**
 * A single ranked work item, mirroring the RankedWorkItem interface in
 * agent/src/coding/work-selector.ts (type/phase are string enums there — validated
 * here for real, since this is a request body needing genuine validation,
 * not just an opaque Json passthrough).
 *
 * `phase` MUST stay in lockstep with RankedWorkItem["phase"] in
 * agent/src/coding/work-selector.ts — the loop orchestrator POSTs a snapshot every
 * tick, so a phase the agent can emit but this enum doesn't list 400s the
 * whole snapshot (PDR-4.1 added "plan").
 */
const WorkQueuePrioritySchema = z.enum(["low", "medium", "high"]);

const RankedWorkItemSchema = z
  .object({
    type: z.enum(["task", "pr"]).openapi({ example: "task" }),
    id: z.string().openapi({ example: "WLS-2.2" }),
    title: z
      .string()
      .optional()
      .openapi({ example: "Add work queue snapshot endpoints" }),
    phase: z
      .enum(["dev-task", "plan", "command", "review", "patch", "merge"])
      .openapi({ example: "dev-task" }),
    age: z.string().openapi({
      example: "2026-01-01T00:00:00.000Z",
      description: "ISO timestamp",
    }),
    repo: z.string().optional().openapi({
      example: "org/repo",
      description:
        "The task's `org/repo`, present on task items whose candidate carried one (PR items encode their repo in the id). Used to annotate eligible agents for task rows.",
    }),
    priority: WorkQueuePrioritySchema.optional().openapi({
      example: "low",
      description: "Declared priority. Absent from older agents.",
    }),
    effectivePriority: WorkQueuePrioritySchema.optional().openapi({
      example: "medium",
      description:
        "Priority the agent ranked the item by, after low-priority aging. Absent from older agents.",
    }),
  })
  .openapi("RankedWorkItem");

export type RankedWorkItem = z.infer<typeof RankedWorkItemSchema>;

/**
 * POST /agents/:id/work-queue body — the envelope an agent pushes each time
 * it recomputes its ranked work queue. Upserts the single row for that
 * agentId, overwriting any prior snapshot.
 */
export const PushWorkQueueSnapshotBodySchema = z
  .object({
    computedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    items: z.array(RankedWorkItemSchema),
  })
  .openapi("PushWorkQueueSnapshotBody");

/**
 * GET /agents/:id/work-queue response — the latest pushed snapshot.
 */
export const AgentWorkQueueSnapshotSchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    agentId: z.string().openapi({ example: "clx1234567890" }),
    computedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    items: z.array(RankedWorkItemSchema),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
  })
  .openapi("AgentWorkQueueSnapshot");
