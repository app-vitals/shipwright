/**
 * admin/src/coding/admin-ui-session-admin-actions.ts
 * POST /admin/sessions/:slug/assign-to-me (ACM-8.4).
 *
 * A form post from the session detail page — mutates the session owner via
 * the task-store's `PATCH /sessions/:slug` and redirects back to the detail
 * page with a `?success=`/`?error=` flash-message query param. Allowed for
 * anyone who can view the session (the detail page's own check). Archive,
 * unarchive and rename are no longer offered (SAR-1.1).
 */

import type { AdminUIEnv } from "@app-vitals/agent-admin/ui";
import type { Hono, MiddlewareHandler } from "hono";

/** The fields the form-post action may patch (owner is an email; ACM-8.1 derives the id). */
type SessionActionPatch = { owner?: string };

export interface SessionAdminActionsDeps {
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  /**
   * Apply an owner patch to a session via the task-store's
   * `PATCH /sessions/:slug` (SESH-3.1, admin-token only). If absent (the
   * admin service has no task-store configured) or if it throws, the route
   * redirects back to the detail page with an `?error=` flash rather than
   * throwing.
   */
  patchTaskStoreSession?: (
    slug: string,
    patch: SessionActionPatch,
    accountId?: string,
  ) => Promise<unknown>;
  /**
   * ACM-8.4: whether the caller may view the session (the detail page's own
   * check) and which account its row lives in. Absent → Assign to me is
   * refused (fail-closed).
   */
  resolveSessionViewAccess?: (
    isAdmin: boolean,
    userEmail: string,
    slug: string,
    accountQuery: string | undefined,
  ) => Promise<{ allowed: boolean; accountId?: string; pinned?: boolean }>;
}

/**
 * Maps the `?success=`/`?error=` query-param slugs this module redirects
 * with to a human-readable banner message. Exported so admin-ui.ts's
 * GET /admin/sessions/:id route can render the same messages in the notice
 * banner without duplicating the mapping.
 */
export const SESSION_ADMIN_ACTION_MESSAGES: Record<string, string> = {
  assigned: "Session assigned to you.",
  assign_failed: "Failed to assign the session to you. Please try again.",
};

function sessionDetailPath(slug: string, accountId?: string): string {
  const base = `/admin/sessions/${encodeURIComponent(slug)}`;
  return accountId
    ? `${base}?accountId=${encodeURIComponent(accountId)}`
    : base;
}

/** Appends a `?success=`/`?error=` flash to a detail path. */
function withFlash(path: string, flash: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}${flash}`;
}

/**
 * Registers POST /admin/sessions/:slug/assign-to-me onto the
 * given app. Called from admin-ui.ts's createAdminUIApp() alongside its
 * other route-registration blocks.
 */
export function registerSessionAdminActionsRoutes(
  app: Hono<AdminUIEnv>,
  deps: SessionAdminActionsDeps,
): void {
  /** Applies the patch, swallowing failures into a boolean so every route
   * below can redirect with an error flash instead of throwing/crashing —
   * whether the failure is a missing dependency (task-store not configured)
   * or the fetcher itself throwing (task-store unreachable). */
  async function applyPatch(
    slug: string,
    patch: SessionActionPatch,
    accountId: string | undefined,
  ): Promise<"ok" | "not_found" | "failed"> {
    if (!deps.patchTaskStoreSession) return "failed";
    try {
      const updated = await deps.patchTaskStoreSession(slug, patch, accountId);
      return updated === null ? "not_found" : "ok";
    } catch (err) {
      console.error(
        '[session-admin-actions] patchTaskStoreSession failed for "%s":',
        slug,
        err,
      );
      return "failed";
    }
  }

  // ACM-8.4: anyone who can view the session (the detail page's check, incl.
  // members) may assign it to themselves. Sends the email only; the
  // task-store derives ownerId (ACM-8.1). Refused callers get a 404.
  app.post(
    "/admin/sessions/:slug/assign-to-me",
    deps.requireAuth,
    async (c) => {
      const slug = c.req.param("slug") ?? "";
      let access: Awaited<
        ReturnType<
          NonNullable<SessionAdminActionsDeps["resolveSessionViewAccess"]>
        >
      > = { allowed: false };
      try {
        access = deps.resolveSessionViewAccess
          ? await deps.resolveSessionViewAccess(
              c.var.isAdmin,
              c.var.userEmail,
              slug,
              c.req.query("accountId") || undefined,
            )
          : { allowed: false };
      } catch (err) {
        console.error("[session-admin-actions] view check failed:", err);
      }
      if (!access.allowed) return new Response("Not Found", { status: 404 });
      const outcome = await applyPatch(
        slug,
        { owner: c.var.userEmail },
        access.accountId,
      );
      if (outcome === "not_found")
        return new Response("Not Found", { status: 404 });
      const path = sessionDetailPath(
        slug,
        access.pinned ? undefined : access.accountId,
      );
      return c.redirect(
        withFlash(
          path,
          outcome === "ok" ? "success=assigned" : "error=assign_failed",
        ),
        302,
      );
    },
  );
}
