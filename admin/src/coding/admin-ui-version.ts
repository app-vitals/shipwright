/**
 * admin/src/coding/admin-ui-version.ts
 * GET /admin/version — a read-only page showing the chart version and image
 * tags from the SHIPWRIGHT_VERSIONS payload (injected as deps.shipwrightVersions).
 * Not linked from any nav; shows only what the payload carries.
 */

import type { AdminUIEnv } from "@app-vitals/agent-admin/ui";
import {
  escapeHtml,
  renderAdminPage,
  renderAdminToolbar,
} from "@app-vitals/agent-admin/ui";
import type { Hono, MiddlewareHandler } from "hono";

export interface VersionInfo {
  chart: string;
  images: { name: string; tag: string }[];
  agentTypes: { type: string; tag: string }[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Parse the SHIPWRIGHT_VERSIONS JSON; null when unset or malformed. */
export function parseVersionInfo(raw: string | undefined): VersionInfo | null {
  if (!raw) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(data) || typeof data.chart !== "string") return null;
  if (!isRecord(data.images)) return null;
  const images: VersionInfo["images"] = [];
  const agentTypes: VersionInfo["agentTypes"] = [];
  for (const [name, value] of Object.entries(data.images)) {
    if (name === "agentTypes") {
      if (!isRecord(value)) return null;
      for (const [type, tag] of Object.entries(value)) {
        if (typeof tag !== "string") return null;
        agentTypes.push({ type, tag });
      }
    } else {
      if (typeof value !== "string") return null;
      images.push({ name, tag: value });
    }
  }
  return { chart: data.chart, images, agentTypes };
}

export function renderVersionPage(
  userEmail: string,
  info: VersionInfo | null,
): string {
  const body = info
    ? `<div class="card"><p>Chart version: <code data-chart-version>${escapeHtml(info.chart)}</code></p>
<table style="font-size:13px;width:100%"><thead><tr><th align="left">Image</th><th align="left">Tag</th></tr></thead><tbody>${[
        ...info.images.map((i) => ({ label: i.name, tag: i.tag })),
        ...info.agentTypes.map((a) => ({
          label: `agent type: ${a.type}`,
          tag: a.tag,
        })),
      ]
        .map(
          (r) =>
            `<tr><td>${escapeHtml(r.label)}</td><td><code>${escapeHtml(r.tag)}</code></td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : `<div class="card"><p class="empty-state">Version info not available</p></div>`;
  return renderAdminPage({
    title: "Version — Shipwright Admin",
    body: `${renderAdminToolbar(userEmail, "/admin/version")}
  <div class="vos-page"><div class="page-header"><h1 class="page-title">Version</h1></div>${body}</div>`,
  });
}

export function registerVersionRoute(
  app: Hono<AdminUIEnv>,
  deps: {
    requireAuth: MiddlewareHandler<AdminUIEnv>;
    html: (body: string, init?: { status?: number }) => Response;
    shipwrightVersions?: string | undefined;
  },
): void {
  app.get("/admin/version", deps.requireAuth, (c) =>
    deps.html(
      renderVersionPage(
        c.var.userEmail,
        parseVersionInfo(deps.shipwrightVersions),
      ),
    ),
  );
}
