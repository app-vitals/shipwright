/**
 * agent/src/agent-phase-methodology.ts
 * AgentPhaseMethodologyService — CRUD for per-phase subagent-type overrides.
 *
 * Each row records which subagent type (e.g. a custom Specialty name) should
 * handle one pipeline phase — prd, plan-session, review, patch, deploy, or
 * dev-task — for a given agent, overriding that phase's default methodology.
 * A row with `subagentType: null` (or the absence of a row) means "use the
 * default". The unique constraint on [agentId, phase] makes upsert()
 * idempotent — one override row per phase per agent — mirroring
 * AgentToolService.add() and AgentPluginService.add()'s upsert pattern.
 *
 * The six valid phase values are enforced by the caller (agents-api.ts's Zod
 * `PhaseParamSchema`) — this service accepts any string, mirroring how
 * AgentTool's `pattern` field is unconstrained at the service/DB layer.
 */

import { BadRequestError, NotFoundError } from "@app-vitals/agent-admin/auth";
import type {
  PhaseMethodologyApplyResult,
  PhaseMethodologyTemplateEntry,
} from "@app-vitals/agent-admin/boot";
import { AGENT_PHASES } from "@app-vitals/agent-admin/openapi";
import type {
  AgentPhaseMethodology,
  PrismaClient,
} from "@app-vitals/agent-admin/prisma/client/client.ts";
import type { PrismaTransactionClient } from "@app-vitals/agent-admin/services";

export type { AgentPhaseMethodology };

/** Phase that accepts a comma-separated list of subagent types (with optional @model). */
export const MULTI_SUBAGENT_PHASE = "review";
/** Maximum entries in a comma-separated subagent list (after de-duplication). */
export const MAX_SUBAGENTS = 5;

/** Tier names accepted in a `subagent_type@model` review entry. */
export const REVIEW_MODELS = ["haiku", "sonnet", "opus"] as const;

/** Codex model slug accepted in place of a tier name, e.g. `gpt-5.5`. */
const CODEX_MODEL_SLUG = /^gpt-[a-z0-9][a-z0-9._-]*$/;

function isAcceptedModel(model: string): boolean {
  return (
    (REVIEW_MODELS as readonly string[]).includes(model) ||
    CODEX_MODEL_SLUG.test(model)
  );
}

/** Drop a single leading `$` (Codex skill-style prefix) from a subagent type. */
function stripTypePrefix(type: string): string {
  return type.startsWith("$") ? type.slice(1).trim() : type;
}

/**
 * Normalize a `subagentType` value for a phase. `null` passes through.
 * The `review` phase accepts a single entry or a comma-separated list; each
 * entry is `subagent_type` or `subagent_type@model` (model a REVIEW_MODELS tier or a `gpt-` slug).
 * A leading `$` on the type is accepted and stripped.
 * Whitespace around entries, types and models is trimmed and the result is
 * stored as `type@model` with no spaces. Duplicates are detected by subagent
 * type ignoring model: identical entries collapse (first wins), the same type
 * with different models is rejected. The list is capped at MAX_SUBAGENTS.
 * Other phases accept a single plain value only: a comma list or an `@model`
 * suffix is rejected. Throws BadRequestError on violation.
 */
export function normalizeSubagentList(
  phase: string,
  subagentType: string | null,
): string | null {
  if (subagentType === null) return subagentType;
  if (phase !== MULTI_SUBAGENT_PHASE) {
    if (subagentType.includes(",")) {
      throw new BadRequestError(
        `subagentType may be a comma-separated list only for the ${MULTI_SUBAGENT_PHASE} phase`,
      );
    }
    if (subagentType.includes("@")) {
      throw new BadRequestError(
        `subagentType may carry an @model suffix only for the ${MULTI_SUBAGENT_PHASE} phase`,
      );
    }
    return stripTypePrefix(subagentType);
  }
  const seen = new Map<string, string>();
  for (const raw of subagentType.split(",")) {
    const entry = raw.trim();
    if (entry === "") {
      throw new BadRequestError(
        "subagentType list must not contain empty entries",
      );
    }
    const at = entry.indexOf("@");
    const type = stripTypePrefix(
      (at === -1 ? entry : entry.slice(0, at)).trim(),
    );
    const model = at === -1 ? null : entry.slice(at + 1).trim();
    if (type === "") {
      throw new BadRequestError(
        "subagentType entries must have a subagent type before any @model suffix",
      );
    }
    if (model !== null && !isAcceptedModel(model)) {
      throw new BadRequestError(
        `subagentType model must be one of: ${REVIEW_MODELS.join(", ")}, or a Codex model slug such as gpt-5.5`,
      );
    }
    const normalized = model === null ? type : `${type}@${model}`;
    const prior = seen.get(type);
    if (prior !== undefined && prior !== normalized) {
      throw new BadRequestError(
        `subagentType list names ${type} more than once with different models`,
      );
    }
    if (prior === undefined) seen.set(type, normalized);
  }
  if (seen.size > MAX_SUBAGENTS) {
    throw new BadRequestError(
      `subagentType list may contain at most ${MAX_SUBAGENTS} entries`,
    );
  }
  return [...seen.values()].join(",");
}

export class AgentPhaseMethodologyService {
  constructor(private prisma: PrismaClient) {}

  /**
   * Enabled phase-methodology rows for an agent, ordered by phase. Tombstoned
   * (`enabled: false`) rows are omitted: this is what GET /agents/:id/config
   * reads. Use listAll() to see tombstones.
   */
  async list(agentId: string): Promise<AgentPhaseMethodology[]> {
    return this.prisma.agentPhaseMethodology.findMany({
      where: { agentId, enabled: true },
      orderBy: { phase: "asc" },
    });
  }

  /** Every row for an agent, tombstones included, ordered by phase. */
  async listAll(agentId: string): Promise<AgentPhaseMethodology[]> {
    return this.prisma.agentPhaseMethodology.findMany({
      where: { agentId },
      orderBy: { phase: "asc" },
    });
  }

  /**
   * Upsert the subagentType override for one phase. The row becomes `custom`
   * and enabled, so a later template reconcile treats it as the agent's own
   * choice (and clears a tombstone).
   * `subagentType` may be a comma-separated list (max 5) for the `review`
   * phase only — see normalizeSubagentList(). Passing `null` clears the
   * override — the row is kept with a null value (rather than deleted),
   * mirroring AgentPluginService.add()'s `version: null` convention.
   *
   * @param client - defaults to `this.prisma`; pass the `tx` argument from a
   *   caller's `prisma.$transaction(async (tx) => ...)` to make this write
   *   participate in that transaction.
   */
  async upsert(
    agentId: string,
    phase: string,
    subagentType: string | null,
    client: PrismaTransactionClient = this.prisma,
  ): Promise<AgentPhaseMethodology> {
    const normalized = normalizeSubagentList(phase, subagentType);
    return client.agentPhaseMethodology.upsert({
      where: { agentId_phase: { agentId, phase } },
      create: {
        agentId,
        phase,
        subagentType: normalized,
        rowSource: "custom",
        enabled: true,
      },
      update: { subagentType: normalized, rowSource: "custom", enabled: true },
    });
  }

  /**
   * Remove one phase's override. A template row is tombstoned (kept, disabled,
   * marked custom) so a later reconcile does not re-add it; a custom row is
   * deleted. Throws NotFoundError when the agent has no row for the phase.
   */
  async remove(agentId: string, phase: string): Promise<void> {
    const existing = await this.prisma.agentPhaseMethodology.findUnique({
      where: { agentId_phase: { agentId, phase } },
    });
    if (!existing) {
      throw new NotFoundError(`phase-methodology ${phase} not found`);
    }
    if (existing.rowSource === "template") {
      await this.prisma.agentPhaseMethodology.update({
        where: { id: existing.id },
        data: { enabled: false, rowSource: "custom" },
      });
      return;
    }
    await this.prisma.agentPhaseMethodology.delete({
      where: { id: existing.id },
    });
  }

  /**
   * Template-apply port: throws (the platform returns 422) for an unknown
   * phase or an invalid subagent type. Reuses the PUT route's validators.
   */
  validate(phase: string, value: string): void {
    if (!(AGENT_PHASES as readonly string[]).includes(phase)) {
      throw new Error(`unknown phase: ${phase}`);
    }
    normalizeSubagentList(phase, value);
  }

  /**
   * Template-apply port. Reconciles the agent's rows with the template's
   * `desired` entries (the full merged list):
   * - missing → created as a template row
   * - template row → updated in place
   * - custom row equal to the template → adopted (becomes a template row)
   * - custom row that differs → left alone and reported as a conflict
   * - tombstone → honored (left alone)
   * - template row the template no longer lists → deleted
   */
  async applyTemplate(
    agentId: string,
    desired: PhaseMethodologyTemplateEntry[],
  ): Promise<PhaseMethodologyApplyResult> {
    const wanted = new Map<string, string | null>();
    for (const entry of desired) {
      this.validate(entry.phase, entry.subagentType);
      wanted.set(
        entry.phase,
        normalizeSubagentList(entry.phase, entry.subagentType),
      );
    }
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.agentPhaseMethodology.findMany({
        where: { agentId },
      });
      const byPhase = new Map(rows.map((r) => [r.phase, r]));
      const result = { created: 0, updated: 0, adopted: 0, deleted: 0 };
      const conflicts: string[] = [];
      for (const [phase, subagentType] of wanted) {
        const row = byPhase.get(phase);
        if (!row) {
          await tx.agentPhaseMethodology.create({
            data: {
              agentId,
              phase,
              subagentType,
              rowSource: "template",
              enabled: true,
            },
          });
          result.created++;
        } else if (row.rowSource === "template") {
          if (row.subagentType !== subagentType || !row.enabled) {
            await tx.agentPhaseMethodology.update({
              where: { id: row.id },
              data: { subagentType, enabled: true },
            });
            result.updated++;
          }
        } else if (!row.enabled) {
          // Tombstone: the agent removed this template row; keep it removed.
        } else if (row.subagentType === subagentType) {
          await tx.agentPhaseMethodology.update({
            where: { id: row.id },
            data: { rowSource: "template" },
          });
          result.adopted++;
        } else {
          conflicts.push(phase);
        }
      }
      for (const row of rows) {
        if (row.rowSource === "template" && !wanted.has(row.phase)) {
          await tx.agentPhaseMethodology.delete({ where: { id: row.id } });
          result.deleted++;
        }
      }
      return { ...result, conflicts };
    });
  }

  /**
   * Template-reset port. Drops the agent's custom rows (tombstones included)
   * — only `only`'s row when given — then re-applies `desired`.
   */
  async resetTemplate(
    agentId: string,
    desired: PhaseMethodologyTemplateEntry[],
    only?: string,
  ): Promise<PhaseMethodologyApplyResult> {
    await this.prisma.agentPhaseMethodology.deleteMany({
      where: {
        agentId,
        rowSource: "custom",
        ...(only === undefined ? {} : { phase: only }),
      },
    });
    return this.applyTemplate(agentId, desired);
  }
}
