/**
 * lib/export-guard.ts
 * Session-required guard for export routes. Exports carry whole task lists, so
 * a bearer-only API key is refused even though it is valid for /metrics/*.
 *
 * Runs after the combined auth middleware: a browser session sets
 * `sessionUser`; bearer and dev-auth callers do not. Offline mode and
 * dashboard dev-auth bypass the check, exactly as they bypass the dashboard's
 * session gate.
 *
 * 401 when no caller was authenticated at all, 403 for an authenticated
 * caller that has no session.
 */

import { createMiddleware } from "hono/factory";
import type { AuthEnv } from "./api-auth.ts";

export interface ExportGuardOptions {
  offlineMode?: boolean;
  dashboardDevAuth?: boolean;
}

export function createExportSessionGuard(options: ExportGuardOptions = {}) {
  const bypass =
    options.offlineMode === true || options.dashboardDevAuth === true;
  return createMiddleware<AuthEnv>(async (c, next) => {
    if (bypass) return next();
    if (c.get("sessionUser")) return next();
    if (!c.get("caller")) return c.json({ error: "Unauthorized" }, 401);
    return c.json({ error: "Export requires a signed-in session" }, 403);
  });
}
