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

import { BadRequestError } from "@app-vitals/agent-admin/errors";
import type {
  AgentPhaseMethodology,
  PrismaClient,
} from "@app-vitals/agent-admin/prisma/client/client.ts";
import type { PrismaTransactionClient } from "@app-vitals/agent-admin/prisma-tx";

export type { AgentPhaseMethodology };

/** Phase that accepts a comma-separated list of subagent types (with optional @model). */
export const MULTI_SUBAGENT_PHASE = "review";
/** Maximum entries in a comma-separated subagent list (after de-duplication). */
export const MAX_SUBAGENTS = 5;

/** Models accepted in a `subagent_type@model` review entry. */
export const REVIEW_MODELS = ["haiku", "sonnet", "opus"] as const;

/**
 * Normalize a `subagentType` value for a phase. `null` passes through.
 * The `review` phase accepts a single entry or a comma-separated list; each
 * entry is `subagent_type` or `subagent_type@model` (model in REVIEW_MODELS).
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
    return subagentType;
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
    const type = (at === -1 ? entry : entry.slice(0, at)).trim();
    const model = at === -1 ? null : entry.slice(at + 1).trim();
    if (type === "") {
      throw new BadRequestError(
        "subagentType entries must have a subagent type before any @model suffix",
      );
    }
    if (
      model !== null &&
      !(REVIEW_MODELS as readonly string[]).includes(model)
    ) {
      throw new BadRequestError(
        `subagentType model must be one of: ${REVIEW_MODELS.join(", ")}`,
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
   * List all phase-methodology overrides for a given agent, ordered by phase.
   */
  async list(agentId: string): Promise<AgentPhaseMethodology[]> {
    return this.prisma.agentPhaseMethodology.findMany({
      where: { agentId },
      orderBy: { phase: "asc" },
    });
  }

  /**
   * Upsert the subagentType override for one phase.
   * `subagentType` may be a comma-separated list (max 5) for the `review`
   * phase only — see normalizeSubagentList(). Passing `null` clears the override — the row is kept with
   * a null value (rather than deleted), mirroring AgentPluginService.add()'s
   * `version: null` "use the default" convention.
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
      create: { agentId, phase, subagentType: normalized },
      update: { subagentType: normalized },
    });
  }
}
