/**
 * admin/src/coding/admin-ui-agent-cards.ts
 * The coding extension's agent detail page cards (Recent Verification
 * Activity, GitHub installations, phase methodology) and the card slots that
 * contribute them through AdminExtension.agentDetailCards. Moved out of
 * admin-ui-pages.ts / admin-ui.ts's agent detail route (AEP-3.2).
 */

import type { AgentDetailCardSlot } from "@app-vitals/agent-admin/boot";
import { AGENT_PHASES } from "@app-vitals/agent-admin/openapi";
import type {
  AgentCronRunService,
  AgentGitHubInstallationsService,
} from "@app-vitals/agent-admin/services";
import { escapeHtml, sourceLabel } from "@app-vitals/agent-admin/ui";
import {
  renderVerificationActivityCard,
  type VerificationCheckItem,
} from "./admin-ui-verification-cards.ts";
import type { PrListItem } from "./admin-ui-work-item-pages.ts";
import type { AgentPhaseMethodologyService } from "./agent-phase-methodology.ts";
import { renderHelpTip } from "./help-catalogue.ts";
import { buildVerificationActivityRollup } from "./verification-checks.ts";

export interface GitHubInstallationsCardData {
  reportedAt: Date | string;
  installations: Array<{
    owner: string;
    installationId: number;
    state: string;
    /** Omitted by older agents, which count as the single legacy App. */
    appId?: string;
    lastError?: string | null;
  }>;
}

/** A snapshot older than this renders a stale warning (MGI-4.3). */
const GITHUB_INSTALLATIONS_STALE_MS = 90 * 60 * 1000;

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/**
 * Renders the "GitHub Installations" card on the agent's General tab as a
 * one-line summary (App count, installation count, stale flag) linking to the
 * Access & identity tab, where the per-App installations live. Returns "" when there is
 * no snapshot. Read-only: admin never calls GitHub or the agent for this.
 */
export function renderGitHubInstallationsCard(
  agentId: string,
  snapshot: GitHubInstallationsCardData | null | undefined,
  now: Date,
  timezone: string,
): string {
  if (!snapshot) return "";
  const reported = new Date(snapshot.reportedAt);
  const validDate = !Number.isNaN(reported.getTime());
  const fmt = validDate
    ? reported.toLocaleString("en-US", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: timezone,
      })
    : String(snapshot.reportedAt);
  const stale =
    validDate &&
    now.getTime() - reported.getTime() > GITHUB_INSTALLATIONS_STALE_MS;
  const staleHtml = stale
    ? `<div class="alert alert-warning">Stale: last reported ${escapeHtml(fmt)} (over 90 minutes ago). The agent may be down or unable to reach admin.</div>`
    : "";
  const apps = new Set(snapshot.installations.map((i) => i.appId ?? ""));
  const href = `/admin/agents/${encodeURIComponent(agentId)}/access`;
  const summary = `${plural(apps.size, "App")}, ${plural(snapshot.installations.length, "installation")}`;
  return `<div class="card" id="github-installations" style="margin-bottom:16px">
      <div class="card-title">GitHub Installations</div>
      ${staleHtml}
      <div style="font-size:13px">${escapeHtml(summary)} · <a href="${escapeHtml(href)}">View on Access &amp; identity</a></div>
      <div style="font-size:11px;color:var(--vos-text-faint, #9ca3af);margin-top:8px">Reported ${escapeHtml(fmt)}</div>
    </div>`;
}

/**
 * View-model row for the Phase Methodology panel — one per configured
 * override (unconfigured phases are simply absent from the list the caller
 * passes in; renderPhaseMethodologyCard merges against the fixed AGENT_PHASES
 * set to show "default" for phases with no row here).
 */
export interface PhaseMethodologyItem {
  phase: string;
  subagentType: string | null;
  /** "template" rows come from the account template; "custom" are the agent's own. Defaults to custom. */
  rowSource?: "template" | "custom";
  /** false marks a tombstone: a template row the agent removed. Defaults to true. */
  enabled?: boolean;
}

/**
 * The Phase Methodology card (PMC-1.2): one row per fixed AGENT_PHASES entry,
 * each with a Save form posting to the coding UI's phase-methodology route.
 * Only overridden phases need to be present in `phaseMethodology`; any phase
 * absent there renders "default".
 */
export function renderPhaseMethodologyCard(
  agentId: string,
  phaseMethodology: readonly PhaseMethodologyItem[],
): string {
  const phaseMethodologyByPhase = new Map(
    phaseMethodology.map((pm) => [pm.phase, pm]),
  );
  const phaseMethodologyRows = AGENT_PHASES.map((phase) => {
    const row = phaseMethodologyByPhase.get(phase);
    const disabled = row?.enabled === false;
    // A tombstone keeps its old value server-side, but the phase runs the
    // default, so the card shows no value and the Save form starts empty.
    const subagentType = disabled ? null : (row?.subagentType ?? null);
    const badge = disabled
      ? ' <span class="badge badge-red" title="Removed from this agent; the account template will not re-add it">disabled</span>'
      : row?.rowSource === "template" && subagentType
        ? ` <span class="badge badge-blue" title="Set by the account template">${sourceLabel({ source: "template" })}</span>`
        : row?.rowSource === "custom" && subagentType
          ? ` <span class="badge badge-gray" title="Set on this agent">${sourceLabel({ source: "custom" })}</span>`
          : "";
    return `<tr>
      <td class="mono">${escapeHtml(phase)}</td>
      <td>${subagentType ? escapeHtml(subagentType) : '<span style="color:var(--vos-text-faint, #9ca3af)">default</span>'}${badge}</td>
      <td style="white-space:nowrap">
        <form method="POST" action="/admin/agents/${escapeHtml(agentId)}/phase-methodology/${escapeHtml(phase)}" style="display:flex;gap:4px">
          <input name="subagentType" type="text" class="form-input" style="font-size:11px;padding:3px 6px" placeholder="default" value="${subagentType ? escapeHtml(subagentType) : ""}" />
          <button type="submit" class="btn btn-secondary" style="font-size:11px;padding:3px 8px">Save</button>
        </form>
      </td>
    </tr>`;
  }).join("\n");

  return `<div class="card">
      <div class="card-title">Phase Methodology</div>
      <p style="font-size:12px;color:var(--vos-text-muted, #6b7280);margin-bottom:12px">
        Override which subagent type handles each pipeline phase. Each entry is <code>subagent_type</code> or <code>subagent_type@model</code> (model: haiku, sonnet, opus or a Codex slug such as gpt-5.5; a leading $ on the type is ignored). The review phase also accepts a comma-separated list (up to 5, duplicates dropped); other phases take a single plain value with no @model. Clear the field and Save to fall back to the default.
      </p>
      <div class="data-table-wrapper">
        <table class="data-table">
          <thead>
            <tr>
              <th>Phase ${renderHelpTip("phase-methodology-phase", "Phase")}</th>
              <th>Subagent Type ${renderHelpTip("phase-methodology-subagent-type", "Subagent Type")}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${phaseMethodologyRows}
          </tbody>
        </table>
      </div>
    </div>`;
}

/** Deps for the coding extension's agent detail card slots. */
export interface CodingAgentDetailCardDeps {
  agentCronRunService: Pick<AgentCronRunService, "listForAgent">;
  agentPhaseMethodologyService: Pick<AgentPhaseMethodologyService, "listAll">;
  /** Absent → the GitHub installations card renders nothing. */
  agentGitHubInstallationsService?: Pick<
    AgentGitHubInstallationsService,
    "get"
  >;
  /** Absent → the verification activity card renders nothing. */
  fetchVerificationChecks?: (
    params: URLSearchParams,
    accountId?: string,
  ) => Promise<{ checks: VerificationCheckItem[]; total?: number }>;
  fetchTaskStorePrs?: (
    params: URLSearchParams,
    accountId?: string,
  ) => Promise<{ prs: PrListItem[] }>;
}

/**
 * The coding extension's cards on the agent detail page, in page order:
 * Recent Verification Activity and GitHub Installations in the header, Phase
 * Methodology in the Configuration group. Each slot always renders (possibly
 * an empty string) so the header keeps its fixed layout.
 */
export function codingAgentDetailCards(
  deps: CodingAgentDetailCardDeps,
): AgentDetailCardSlot[] {
  return [
    {
      name: "verification-activity",
      // Lightweight rollup of recent verification-check activity (LVB-5.3 AC2)
      // across this agent's recently-dispatched tasks/PRs — see
      // buildVerificationActivityRollup()'s doc comment for why this reuses
      // cron-run dispatch targets rather than a dedicated task-store query.
      // The rollup always reads only the agent's own account (admins too), so
      // a repo#number shared with another account can't surface its checks.
      render: async (ctx) => {
        const recentRuns = await deps.agentCronRunService.listForAgent(
          ctx.agentId,
          { limit: 20 },
        );
        // An agent with no account has no account-scoped checks or PRs to
        // read, so the rollup skips the fetchers rather than guessing one.
        const accountId = ctx.accountId;
        const { fetchVerificationChecks, fetchTaskStorePrs } = deps;
        const verificationActivity = await buildVerificationActivityRollup(
          recentRuns.items,
          accountId !== null && fetchVerificationChecks
            ? (params) => fetchVerificationChecks(params, accountId)
            : undefined,
          accountId !== null && fetchTaskStorePrs
            ? (params) => fetchTaskStorePrs(params, accountId)
            : undefined,
        );
        return renderVerificationActivityCard(verificationActivity);
      },
    },
    {
      name: "github-installations",
      // Stored snapshot only — admin never calls GitHub or the agent here.
      // A read failure just omits the card.
      render: async (ctx) => {
        const githubInstallations =
          (await deps.agentGitHubInstallationsService
            ?.get(ctx.agentId)
            .catch(() => null)) ?? null;
        return renderGitHubInstallationsCard(
          ctx.agentId,
          githubInstallations && {
            reportedAt: githubInstallations.reportedAt,
            installations:
              githubInstallations.installations as GitHubInstallationsCardData["installations"],
          },
          new Date(),
          ctx.timezone ?? "UTC",
        );
      },
    },
    {
      name: "phase-methodology",
      placement: "policy",
      render: async (ctx) => {
        const phaseMethodology =
          await deps.agentPhaseMethodologyService.listAll(ctx.agentId);
        return renderPhaseMethodologyCard(
          ctx.agentId,
          phaseMethodology.map((pm) => ({
            phase: pm.phase,
            subagentType: pm.subagentType,
            rowSource: pm.rowSource === "template" ? "template" : "custom",
            enabled: pm.enabled,
          })),
        );
      },
    },
  ];
}
