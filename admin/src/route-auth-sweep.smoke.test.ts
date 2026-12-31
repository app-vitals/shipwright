/**
 * admin/src/route-auth-sweep.smoke.test.ts
 *
 * Every route of the admin app with the coding extension mounted (platform
 * admin UI, coding admin UI and coding API) must reject an unauthenticated
 * request, or be on the explicit public list with a reason. Mounted in-process
 * with fakes that throw if an unauthenticated request reaches them.
 *
 * Route modules swept:
 *   admin/src/coding/admin-ui-coding.ts
 *   admin/src/coding/admin-ui-session-admin-actions.ts
 *   admin/src/coding/admin-ui-sessions-list.ts
 *   admin/src/coding/admin-ui-system-crons.ts
 *   admin/src/coding/admin-ui-version.ts
 *   admin/src/coding/agents-api-coding.ts
 */

import { describe, expect, it } from "bun:test";
import {
  assertRoutesAuthenticated,
  type PublicRoute,
  type SweepApp,
} from "@app-vitals/agent-lib/route-auth-sweep";
import { Hono } from "hono";
import {
  createCodingTestApp,
  makeCodingMockDeps,
} from "./coding/admin-ui-coding.fixtures.ts";
import { createCodingAdminApiApp } from "./coding/agents-api-coding.ts";

/** A fake service whose every method fails the test if it is reached. */
function unreachable<T>(): T {
  return new Proxy(
    {},
    {
      get: (_t, name) => () => {
        throw new Error(`${String(name)} must not be reached unauthenticated`);
      },
    },
  ) as T;
}

const SECTION_ROUTE_PREFIX = "/admin/agents/:id/:section{";

const pub = (method: string, path: string, reason: string): PublicRoute => ({
  method,
  path,
  reason,
});

/**
 * The platform's agent page route, read from the mounted app because its
 * constraint lists the page's tabs and changes when the platform regroups them.
 */
function sectionRoutePath(): string {
  const route = makeApp().routes.find(
    (r) => r.method === "GET" && r.path.startsWith(SECTION_ROUTE_PREFIX),
  );
  if (!route) throw new Error(`no GET ${SECTION_ROUTE_PREFIX}...} route`);
  return route.path;
}

const PUBLIC_ROUTES: PublicRoute[] = [
  pub("GET", "/admin/manifest.webmanifest", "PWA manifest, static"),
  pub("GET", "/admin/sw.js", "PWA service worker, static"),
  pub("GET", "/admin/offline.html", "PWA offline page, static"),
  pub("GET", "/admin/icons/:filename", "PWA icons, static"),
  pub("GET", "/admin/login", "login page"),
  pub("GET", "/admin/auth/google", "starts the Google sign-in redirect"),
  pub("GET", "/admin/auth/okta", "starts the Okta sign-in redirect"),
  pub("GET", "/admin/dev-login", "local-development login; 404 unless enabled"),
  pub(
    "GET",
    "/admin/provision",
    "redirects to /admin/agents/new, which requires a session",
  ),
  pub(
    "POST",
    "/admin/push/notify",
    "service webhook authenticated by a shared bearer token, not a session; 503 when push is disabled",
  ),
  pub(
    "GET",
    sectionRoutePath(),
    "requires a session; the sweep's placeholder segment does not match the section constraint, so it answers 404. Each real section is requested below",
  ),
  pub("GET", "/public/tasks", "read-only public task board, repo-scoped"),
];

function makeApp(): SweepApp {
  const root = new Hono();
  root.route(
    "/",
    createCodingAdminApiApp({
      agentService: unreachable(),
      agentPhaseMethodologyService: unreachable(),
      agentWorkQueueService: unreachable(),
      adherenceService: unreachable(),
      agentTokenService: { validate: async () => null } as never,
      agentMemberService: unreachable(),
      sessionSecret: "s".repeat(32),
      adminApiKeys: new Map(),
    } as never),
  );
  root.route("/", createCodingTestApp(makeCodingMockDeps()));
  return root;
}

describe("admin route authentication sweep", () => {
  it("no route answers unauthenticated requests unless declared public", async () => {
    expect(makeApp().routes.length).toBeGreaterThan(0);
    await assertRoutesAuthenticated(makeApp(), {
      publicRoutes: PUBLIC_ROUTES,
      loginPath: "/admin/login",
    });
  });

  it("every agent page section rejects a request without a session", async () => {
    const sections = sectionRoutePath()
      .slice(SECTION_ROUTE_PREFIX.length, -1)
      .split("|");
    expect(sections.length).toBeGreaterThan(1);
    const app = makeApp();
    await assertRoutesAuthenticated(
      {
        routes: sections.map((section) => ({
          method: "GET",
          path: `/admin/agents/:id/${section}`,
        })),
        request: (path, init) => app.request(path, init),
      },
      { loginPath: "/admin/login" },
    );
  });

  it("GET /admin/version is swept and is not on the public list", () => {
    const registered = makeApp().routes.map((r) => `${r.method} ${r.path}`);
    expect(registered).toContain("GET /admin/version");
    expect(PUBLIC_ROUTES.map((r) => r.path)).not.toContain("/admin/version");
  });

  it("the removed session-follow routes are not registered", () => {
    const registered = makeApp().routes.map((r) => `${r.method} ${r.path}`);
    expect(
      registered.filter((r) =>
        /session-follows|settings\/notifications|sessions\/:slug\/(un)?follow/.test(
          r,
        ),
      ),
    ).toEqual([]);
  });
});
