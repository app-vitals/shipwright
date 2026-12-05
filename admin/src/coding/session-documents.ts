/**
 * admin/src/coding/session-documents.ts
 * Pure helpers and render fragments for a session's planning documents and
 * owner: the document link, the Mine/All default,
 * and the detail page's Documents block. Rendering never calls GitHub — links
 * are derived from the document's own fields.
 */

import { escapeHtml } from "@app-vitals/agent-admin/admin-ui-styles";
import { renderHelpTip } from "./help-catalogue.ts";
import { UNKNOWN_OWNER } from "./owner-display.ts";
import type { components } from "./task-store-types.ts";

/** The slice of the task-store PlanDocumentView this UI reads. */
export type SessionDocument = Pick<
  components["schemas"]["PlanDocumentView"],
  "kind" | "repo" | "path" | "prUrl" | "prState"
>;

/** Owner/home repo/documents fields carried by a session from GET /sessions. */
export interface SessionOwnership {
  owner?: string | null;
  /** ACM-3.3: owning principal id; `owner` is only a legacy fallback. */
  ownerId?: string | null;
  homeRepo?: string | null;
  documents?: SessionDocument[];
}

/**
 * Where a document's path links to: its PR while that PR is open (when the
 * URL is http(s)), nothing once the PR is closed, else the file on main in
 * the document's repo (merged, or no PR info). Null means render plain text.
 */
export function documentLink(doc: SessionDocument): string | null {
  if (doc.prState === "closed") return null;
  if (doc.prState === "open") {
    return doc.prUrl && /^https?:\/\//i.test(doc.prUrl) ? doc.prUrl : null;
  }
  return `https://github.com/${doc.repo}/blob/main/${doc.path}`;
}

export type OwnerView =
  | { mode: "mine"; owner: string }
  | { mode: "all" }
  | { mode: "owner"; owner: string };

/**
 * Resolves the owner view from the `?owner=` param (ACM-3.3: an ownerId, the
 * principal id; `owner` in the result is always an id). Absent param: Mine
 * when the signed-in user's id is known and they own anything, else All. An
 * empty value or `all` is an explicit All; the user's own id is Mine; any
 * other value filters to that principal.
 */
export function resolveOwnerView(
  ownerParam: string | undefined,
  userId: string | null,
  ownsAny: boolean,
): OwnerView {
  const me = userId?.trim() ?? "";
  if (ownerParam === undefined) {
    return me && ownsAny ? { mode: "mine", owner: me } : { mode: "all" };
  }
  const owner = ownerParam.trim();
  if (owner === "" || owner.toLowerCase() === "all") return { mode: "all" };
  if (me && owner === me) return { mode: "mine", owner: me };
  return { mode: "owner", owner };
}

/** The `?owner=` value that reproduces a view (`all` or the owner's id). */
export function ownerViewParam(view: OwnerView): string {
  return view.mode === "all" ? "all" : view.owner;
}

/**
 * The Mine / All switch shared by the sessions and tasks lists. `makeUrl`
 * builds the list URL for a given `?owner=` value (an ownerId); Mine is only
 * offered when the signed-in user's id is known. `ownerLabel` is the display
 * email for a specific-owner badge (the badge never shows a raw id).
 */
export function renderOwnerSwitch(
  view: OwnerView,
  userId: string | null,
  makeUrl: (owner: string) => string,
  ownerLabel: string = UNKNOWN_OWNER,
): string {
  const tab = (label: string, active: boolean, href: string) =>
    `<a href="${escapeHtml(href)}" class="btn ${active ? "btn-primary" : "btn-secondary"}" style="font-size:12px"${active ? ' aria-current="true"' : ""}>${label}</a>`;
  const other =
    view.mode === "owner"
      ? `<span class="badge badge-gray">Owner: ${escapeHtml(ownerLabel)}</span>`
      : "";
  return `<div id="owner-switch" style="display:flex;gap:6px;align-items:center;margin-bottom:16px">
      ${userId ? tab("Mine", view.mode === "mine", makeUrl(userId)) : ""}
      ${tab("All", view.mode === "all", makeUrl("all"))}
      ${other}
    </div>`;
}

const PR_BADGE: Record<string, string> = {
  merged: "badge-green",
  open: "badge-blue",
  closed: "badge-red",
};

function documentRow(doc: SessionDocument): string {
  const link = documentLink(doc);
  const path = escapeHtml(doc.path);
  const pathHtml = link
    ? `<a href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer" style="color:var(--vos-brand, #6366f1);text-decoration:none">${path}</a>`
    : path;
  const prBadge = doc.prState
    ? `<span class="badge ${PR_BADGE[doc.prState] ?? "badge-gray"}">${escapeHtml(doc.prState)}</span>`
    : "";
  return `<tr>
      <td><span class="badge badge-gray">${escapeHtml(doc.kind)}</span></td>
      <td class="mono" style="font-size:11px">${pathHtml}</td>
      <td>${prBadge}</td>
    </tr>`;
}

/** The session detail Documents block; empty string when there are none. */
export function renderDocumentsBlock(
  documents: SessionDocument[] | undefined,
): string {
  if (!documents || documents.length === 0) return "";
  return `<div class="card" id="session-documents" style="margin-bottom:16px">
      <div style="font-size:12px;font-weight:600;color:var(--vos-text-body, #374151);margin-bottom:12px;text-transform:uppercase;letter-spacing:.05em">Documents</div>
      <div class="data-table-wrapper">
        <table class="data-table">
          <thead>
            <tr><th>Kind ${renderHelpTip("session-documents-kind", "Document kind")}</th><th>Path</th><th>PR status ${renderHelpTip("session-documents-pr-status", "Document PR status")}</th></tr>
          </thead>
          <tbody>
            ${documents.map(documentRow).join("\n")}
          </tbody>
        </table>
      </div>
    </div>`;
}

/** Owner and repos line for the session detail header; empty when neither. */
export function renderOwnershipHeader(
  info: SessionOwnership | undefined,
  repos: string[] = [],
): string {
  if (!info) return "";
  const allRepos = [
    ...new Set([...(info.homeRepo ? [info.homeRepo] : []), ...repos]),
  ];
  const parts: string[] = [];
  if (info.owner) {
    parts.push(
      `<span>Owner: <strong>${escapeHtml(info.owner)}</strong></span>`,
    );
  }
  if (allRepos.length > 0) {
    parts.push(
      `<span>Repos: ${allRepos.map((r) => `<span class="badge badge-purple" style="margin-right:4px">${escapeHtml(r)}</span>`).join("")}</span>`,
    );
  }
  if (parts.length === 0) return "";
  return `<div id="session-ownership" style="font-size:13px;color:var(--vos-text-body, #374151);margin-bottom:12px;display:flex;gap:16px;flex-wrap:wrap">${parts.join("")}</div>`;
}
