/**
 * admin/src/coding/admin-ui-sessions.ts
 * GET/POST /admin/settings/notifications — per-user session-notification
 * preferences: the Web Push enable toggle (reuses push-toggle.ts), the
 * autoFollowSessions toggle, the reminderHourLocal input (rendered in
 * SHIPWRIGHT_ADMIN_TZ), and the caller's followed-sessions list with
 * unfollow buttons.
 *
 * Registered into admin-ui.ts's app via registerSessionSettingsRoutes() —
 * kept in its own file rather than growing the already-large admin-ui.ts
 * further, following the same "extracted route module" shape as
 * push-toggle.ts (a self-contained render fragment) but for a full page.
 *
 * SessionFollowService itself (SES-6.1) is out of scope here — this module
 * only renders around it and translates its BadRequestError into a 400.
 */

import type { AdminUIEnv } from "@app-vitals/agent-admin/admin-ui";
import { renderAdminPage } from "@app-vitals/agent-admin/admin-ui-layout";
import {
  type PushTestRouteDeps,
  registerPushTestRoute,
  renderPushTestControl,
} from "@app-vitals/agent-admin/admin-ui-push-test";
import {
  getSettingsNav,
  renderSettingsLayout,
  type SettingsNav,
} from "@app-vitals/agent-admin/admin-ui-settings-layout";
import { escapeHtml } from "@app-vitals/agent-admin/admin-ui-styles";
import { BadRequestError } from "@app-vitals/agent-admin/errors";
import { renderPushToggle } from "@app-vitals/agent-admin/push-toggle";
import type { Hono, MiddlewareHandler } from "hono";
import { renderHelpTip } from "./help-catalogue.ts";
import type {
  SessionFollowRow,
  SessionFollowService,
  UserPrefsRow,
} from "./session-follow-service.ts";

export const NOTIFICATION_SETTINGS_PATH = "/admin/settings/notifications";

/** The narrow slice of SessionFollowService this module calls. */
export type SessionSettingsFollowService = Pick<
  SessionFollowService,
  "listByUser" | "getOrCreatePrefs" | "updatePrefs" | "unfollow"
>;

export interface SessionSettingsDeps {
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  sessionFollowService: SessionSettingsFollowService;
  /** Same derived flag admin-ui.ts uses to gate the chat push toggle. */
  pushEnabled: boolean;
  vapidPublicKey: string;
  /** Backs POST /admin/push/test ("Send test notification"); optional so
   *  callers without push configured need not construct one. */
  pushService?: PushTestRouteDeps["pushService"];
  /** SHIPWRIGHT_ADMIN_TZ (validated at startup), or its default. */
  timezone: string;
  /** admin-ui.ts's shared response helper (headers + PWA head-tag injection). */
  html: (content: string, opts?: { status?: number }) => Response;
}

// ─── Rendering ────────────────────────────────────────────────────────────────

function formatHour12(hour: number): string {
  const period = hour < 12 ? "AM" : "PM";
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:00 ${period}`;
}

function renderFollowRow(follow: SessionFollowRow): string {
  return `<tr>
    <td><a href="/admin/sessions/${encodeURIComponent(follow.sessionSlug)}" style="color:var(--vos-brand, #6366f1);text-decoration:none">${escapeHtml(follow.sessionSlug)}</a></td>
    <td style="text-align:right">
      <form method="POST" action="${NOTIFICATION_SETTINGS_PATH}/unfollow" style="margin:0">
        <input type="hidden" name="sessionSlug" value="${escapeHtml(follow.sessionSlug)}" />${
          follow.accountId
            ? `
        <input type="hidden" name="accountId" value="${escapeHtml(follow.accountId)}" />`
            : ""
        }
        <button type="submit" class="btn btn-secondary" style="font-size:12px">Unfollow</button>
      </form>
    </td>
  </tr>`;
}

/** Shown by the page (and returned with a 400 on save) for a user with no member record. */
export const NO_MEMBER_RECORD_MESSAGE =
  "Your account has no member record, so notification preferences cannot be saved. Ask an account admin to add you as a member.";

/** Matches the UserPrefs schema defaults; display only, never saved. */
const DEFAULT_DISPLAY_PREFS = {
  autoFollowSessions: true,
  reminderHourLocal: 9,
};

function renderNotificationSettingsPage(opts: {
  userEmail: string;
  nav: SettingsNav;
  prefs: UserPrefsRow | null;
  follows: SessionFollowRow[];
  pushEnabled: boolean;
  vapidPublicKey: string;
  timezone: string;
  error?: string;
}): string {
  // No account member record: show defaults, read-only in effect (the POST
  // saves nothing) and say why.
  const prefs = opts.prefs ?? DEFAULT_DISPLAY_PREFS;
  const errorHtml = opts.error
    ? `<div class="alert alert-error">${escapeHtml(opts.error)}</div>`
    : "";

  // Push subscriptions are stored keyed by userEmail — see admin-ui.ts's
  // POST /admin/chat/:agentId/push/subscribe handler, which never reads its
  // own :agentId or the toggle's threadId, only c.var.userEmail. Those path
  // segments are structural, not semantic, so this page (which isn't scoped
  // to any one chat thread) can reuse the existing subscribe/unsubscribe
  // endpoints and renderPushToggle fragment verbatim with placeholder values.
  const pushToggleHtml = renderPushToggle({
    pushEnabled: opts.pushEnabled,
    vapidPublicKey: opts.vapidPublicKey,
    agentId: "settings",
    threadId: "notifications",
  });

  const followRows =
    opts.follows.length === 0
      ? `<tr><td colspan="2" class="empty-state">You are not following any sessions.</td></tr>`
      : opts.follows.map(renderFollowRow).join("\n");

  return renderAdminPage({
    title: "Notification Settings — Shipwright Admin",
    body: renderSettingsLayout({
      userName: opts.userEmail,
      title: "Notification settings",
      nav: opts.nav,
      active: NOTIFICATION_SETTINGS_PATH,
      isAdmin: true,
      body: `
    ${errorHtml}
    <div class="card">
      <div class="card-title">Push notifications ${renderHelpTip("notification-push", "Push notifications")}</div>
      ${
        pushToggleHtml ||
        `<p style="font-size:13px;color:var(--vos-text-muted, #6b7280);margin:0">Push notifications are not configured on this server.</p>`
      }
      ${pushToggleHtml ? renderPushTestControl() : ""}
    </div>
    <div class="card">
      <div class="card-title">Session follow preferences</div>
      <form method="POST" action="${NOTIFICATION_SETTINGS_PATH}">
        <div class="form-group" style="display:flex;align-items:center;gap:6px">
          <input
            id="autoFollowSessions"
            name="autoFollowSessions"
            type="checkbox"
            value="on"
            ${prefs.autoFollowSessions ? "checked" : ""}
          />
          <label class="form-label" for="autoFollowSessions" style="margin-bottom:0">Automatically follow new sessions I can see</label>
          ${renderHelpTip("notification-auto-follow", "Automatic follow")}
        </div>
        <p style="font-size:12px;color:var(--vos-text-muted, #6b7280);margin:-8px 0 12px 22px">Covers any session in the agents and repos you have access to — not just ones you started — from the moment you turn this on.</p>
        <div class="form-group">
          <label class="form-label" for="reminderHourLocal">Reminder hour (0–23, ${escapeHtml(opts.timezone)} time)</label>
          ${renderHelpTip("notification-reminder-hour", "Daily reminder time")}
          <input
            id="reminderHourLocal"
            name="reminderHourLocal"
            type="number"
            min="0"
            max="23"
            step="1"
            class="form-input"
            style="max-width:120px"
            value="${prefs.reminderHourLocal}"
          />
          <p style="font-size:12px;color:var(--vos-text-muted, #6b7280);margin:4px 0 0">Currently ${formatHour12(prefs.reminderHourLocal)} ${escapeHtml(opts.timezone)}.</p>
        </div>
        <button type="submit" class="btn btn-primary">Save</button>
      </form>
    </div>
    <div class="card">
      <div class="card-title">Followed sessions</div>
      <div class="data-table-wrapper">
        <table class="data-table">
          <thead>
            <tr>
              <th>Session</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${followRows}
          </tbody>
        </table>
      </div>
    </div>`,
    }),
  });
}

// ─── Route registration ────────────────────────────────────────────────────────

/**
 * Registers GET/POST /admin/settings/notifications (+ its unfollow action)
 * onto the given app. Called from admin-ui.ts's createAdminUIApp() alongside
 * its other route-registration blocks.
 */
export function registerSessionSettingsRoutes(
  app: Hono<AdminUIEnv>,
  deps: SessionSettingsDeps,
): void {
  registerPushTestRoute(app, {
    requireAuth: deps.requireAuth,
    pushEnabled: deps.pushEnabled,
    pushService: deps.pushService,
  });

  async function loadPageData(userEmail: string) {
    const [prefs, allFollows] = await Promise.all([
      deps.sessionFollowService.getOrCreatePrefs(userEmail),
      deps.sessionFollowService.listByUser(userEmail),
    ]);
    return { prefs, follows: allFollows.filter((f) => !f.muted) };
  }

  app.get(NOTIFICATION_SETTINGS_PATH, deps.requireAuth, async (c) => {
    const userEmail = c.var.userEmail;
    const { prefs, follows } = await loadPageData(userEmail);
    return deps.html(
      renderNotificationSettingsPage({
        userEmail,
        nav: getSettingsNav(c) ?? { sections: [] },
        prefs,
        follows,
        pushEnabled: deps.pushEnabled,
        vapidPublicKey: deps.vapidPublicKey,
        timezone: c.var.timezone ?? deps.timezone,
        ...(prefs ? {} : { error: NO_MEMBER_RECORD_MESSAGE }),
      }),
    );
  });

  app.post(NOTIFICATION_SETTINGS_PATH, deps.requireAuth, async (c) => {
    const userEmail = c.var.userEmail;

    let autoFollowSessions = false;
    let reminderHourLocalRaw = "";
    try {
      const formData = await c.req.formData();
      const rawAuto = formData.get("autoFollowSessions");
      autoFollowSessions = rawAuto === "on" || rawAuto === "true";
      reminderHourLocalRaw = (
        formData.get("reminderHourLocal")?.toString() ?? ""
      ).trim();
    } catch {
      // Malformed body — treated as "no changes to reminderHourLocal, follow
      // toggle unchecked" below, and updatePrefs still runs so
      // autoFollowSessions=false is persisted consistently with an unchecked
      // checkbox submission.
    }

    const reminderHourLocal =
      reminderHourLocalRaw === "" ? undefined : Number(reminderHourLocalRaw);

    let error: string | undefined;
    try {
      const saved = await deps.sessionFollowService.updatePrefs(userEmail, {
        autoFollowSessions,
        reminderHourLocal,
      });
      if (!saved) error = NO_MEMBER_RECORD_MESSAGE;
    } catch (err) {
      if (err instanceof BadRequestError) {
        error = err.message;
      } else {
        throw err;
      }
    }

    const { prefs, follows } = await loadPageData(userEmail);
    return deps.html(
      renderNotificationSettingsPage({
        userEmail,
        nav: getSettingsNav(c) ?? { sections: [] },
        prefs,
        follows,
        pushEnabled: deps.pushEnabled,
        vapidPublicKey: deps.vapidPublicKey,
        timezone: c.var.timezone ?? deps.timezone,
        error,
      }),
      { status: error ? 400 : 200 },
    );
  });

  app.post(
    `${NOTIFICATION_SETTINGS_PATH}/unfollow`,
    deps.requireAuth,
    async (c) => {
      const userEmail = c.var.userEmail;

      let sessionSlug: string | undefined;
      let accountId: string | undefined;
      try {
        const formData = await c.req.formData();
        sessionSlug = formData.get("sessionSlug")?.toString();
        accountId = formData.get("accountId")?.toString() || undefined;
      } catch {
        // fall through — no-op unfollow below when sessionSlug is unset
      }

      if (sessionSlug) {
        // Keyed on account + slug: the row's own account, so another
        // account's same-slug follow is left alone.
        await deps.sessionFollowService.unfollow(
          userEmail,
          sessionSlug,
          accountId,
        );
      }

      return c.redirect(NOTIFICATION_SETTINGS_PATH, 302);
    },
  );
}
