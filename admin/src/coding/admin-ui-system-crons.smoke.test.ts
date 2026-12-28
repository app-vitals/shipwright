/**
 * admin/src/coding/admin-ui-system-crons.smoke.test.ts
 * Smoke tests for GET/POST /admin/settings/system-crons (SCR-1.4), via
 * app.request() against the composed coding admin app. The task-store
 * endpoints and the GitHub-enterprise status API are plain in-memory doubles.
 */

import { describe, expect, it } from "bun:test";
import { makeSessionCookie } from "@app-vitals/agent-admin/testing";
import { SYSTEM_CRON_DOCS } from "../../../plugins/shipwright/scripts/system-cron-text.ts";
import {
  createCodingTestApp,
  makeCodingMockDeps as makeBaseCodingMockDeps,
} from "./admin-ui-coding.fixtures.ts";
import type {
  SystemCronItem,
  SystemCronsFetchers,
} from "./admin-ui-system-crons.ts";
import { CODING_SETTINGS_NAV_ITEMS } from "./coding-settings-nav.ts";
import { HELP_GLOSSARY_URL, lookupHelp } from "./help-catalogue.ts";

/** Base deps plus what the platform merges in from the extension at composition time. */
const makeCodingMockDeps = () => ({
  ...makeBaseCodingMockDeps(),
  settingsNavItems: CODING_SETTINGS_NAV_ITEMS,
  listAccounts: async () => ACCOUNTS,
});

const PATH = "/admin/settings/system-crons";
const ACCOUNTS = [
  { id: "acct-a", name: "Acme A" },
  { id: "acct-b", name: "Acme B" },
];
/** Write routes always carry the account (the card forms add it). */
const Q = "?account=acct-a";

function makeCron(overrides: Partial<SystemCronItem> = {}): SystemCronItem {
  return {
    id: "dep-audit",
    name: "Dependency audit",
    schedule: "0 9 * * 1",
    timezone: "UTC",
    enabled: true,
    titleTemplate: "Audit: {repo}",
    descriptionTemplate: "Audit {repo} deps.",
    accountId: "acct-a",
    ...overrides,
  };
}

function makeStore(seed: SystemCronItem[] = [makeCron({ builtIn: true })]) {
  const crons = [...seed];
  const calls: string[] = [];
  return {
    calls,
    crons,
    fetchSystemCrons: async (accountId: string) => {
      calls.push(`list ${accountId}`);
      return { systemCrons: crons.filter((c) => c.accountId === accountId) };
    },
    patchSystemCron: async (
      id: string,
      patch: {
        repoScope?: "all" | "selected";
        repos?: string[];
        maxOpenTasks?: number;
      },
      accountId: string,
    ) => {
      calls.push(`patch ${id} ${JSON.stringify(patch)}`);
      const cap: unknown = patch.maxOpenTasks;
      if (cap !== undefined && !(Number.isInteger(cap) && (cap as number) > 0))
        throw Object.assign(new Error("task-store PATCH → 422"), {
          status: 422,
          detail: "Max open tasks must be a whole number.",
        });
      if (patch.repoScope === "selected" && !patch.repos?.length)
        throw Object.assign(new Error("task-store PATCH → 422"), {
          status: 422,
          detail: "Select at least one repository, or choose All repositories.",
        });
      const c = crons.find((x) => x.id === id && x.accountId === accountId);
      if (!c) return null;
      Object.assign(c, patch);
      return c;
    },
    setSystemCronEnabled: async (
      id: string,
      enabled: boolean,
      accountId: string,
    ) => {
      calls.push(`${enabled ? "enable" : "disable"} ${id}`);
      const c = crons.find((x) => x.id === id && x.accountId === accountId);
      if (!c) return null;
      c.enabled = enabled;
      return c;
    },
  };
}

const gheApi = (lookup: unknown) => async () =>
  Response.json({ configured: true, installer: null, lookup });

async function adminCookie() {
  return `admin_session=${await makeSessionCookie()}`;
}

function form(fields: Record<string, string>) {
  return {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  };
}

describe("GET /admin/settings/system-crons read-only fields", () => {
  const render = async (timezone?: string) => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore(),
      ...(timezone ? { timezone } : {}),
    });
    const res = await app.request(PATH, {
      headers: { Cookie: await adminCookie() },
    });
    return res.text();
  };

  it("shows templates and schedule as plain text, with no template inputs in the form", async () => {
    const html = await render();
    expect(html).toContain("data-title-template>Audit: {repo}<");
    expect(html).toContain("data-description-template>Audit {repo} deps.<");
    expect(html).toContain("<code data-cron-schedule>0 9 * * 1</code>");
    // The built-in's card has no inputs for these (the create card does).
    const card = html.split('data-system-cron="dep-audit"')[1] ?? "";
    expect(card).not.toContain('name="titleTemplate"');
    expect(card).not.toContain('name="descriptionTemplate"');
    expect(card).not.toContain('name="name"');
    expect(card).not.toContain('name="schedule"');
    expect(card).not.toContain("data-delete-cron");
    expect(card).toContain('name="repoScope"');
  });

  it("renders the next run in the deployment timezone", async () => {
    const utc = await render("UTC");
    const tokyo = await render("Asia/Tokyo");
    expect(utc).toMatch(/data-next-run>[^<]*UTC</);
    expect(tokyo).toMatch(/data-next-run>[^<]*GMT\+9</);
  });
});

describe("GET /admin/settings/system-crons", () => {
  it("lists definitions with toggle and template fields; no banner when the lookup App exists", async () => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore(),
      githubEnterpriseApi: gheApi({ slug: "lookup-app" }),
    });
    const res = await app.request(PATH, {
      headers: { Cookie: await adminCookie() },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Dependency audit");
    expect(html).toContain("Audit: {repo}");
    expect(html).toContain(`${PATH}/dep-audit/disable`);
    expect(html).not.toContain("lookup-app-missing");
    // Admin-only Settings nav entry is present.
    expect(html).toContain(">Settings</a>");
  });

  it("renders each card as a closed <details> with only name, tooltip and badge in the summary", async () => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore([makeCron(), makeCron({ id: "docs-sweep", name: "Docs" })]),
    });
    const html = await (
      await app.request(PATH, { headers: { Cookie: await adminCookie() } })
    ).text();
    const cards = html.match(
      /<details class="card" name="system-cron" data-system-cron="[^"]+"[^>]*>/g,
    );
    expect(cards).toHaveLength(2);
    for (const tag of cards ?? []) expect(tag).not.toMatch(/\bopen\b/);
    const start = html.indexOf('data-system-cron="dep-audit"');
    const summaryEnd = html.indexOf("</summary>", start);
    const summary = html.slice(start, summaryEnd);
    expect(summary).toContain("Dependency audit");
    expect(summary).toContain("Enabled");
    expect(summary).toContain("Schedule");
    expect(summary).toContain("data-scope-summary");
    expect(summary).not.toContain(`${PATH}/dep-audit/disable`);
    expect(summary).not.toContain("<form");
    const body = html.slice(summaryEnd, html.indexOf("</details>", start));
    // nothing collapsible inside a card
    expect(body).not.toContain("<details");
    expect(body).not.toContain("<summary");
    expect(body).toContain("Title template");
    expect(body).toContain(`${PATH}/dep-audit/disable`);
  });

  it("puts every card in one exclusive group and opens only the ?cron= card", async () => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore([makeCron(), makeCron({ id: "docs-sweep", name: "Docs" })]),
    });
    const get = async (qs: string) =>
      (
        await app.request(`${PATH}${qs}`, {
          headers: { Cookie: await adminCookie() },
        })
      ).text();
    const none = await get("");
    // Two crons plus the "Add a custom cron" card, all in the one group.
    expect(
      none.match(/<details class="card" name="system-cron"/g),
    ).toHaveLength(3);
    expect(none).not.toMatch(/data-system-cron="[^"]+" open/);
    const linked = await get("?account=acct-a&cron=docs-sweep");
    expect(linked).toMatch(/data-system-cron="docs-sweep" open>/);
    expect(linked.match(/data-system-cron="[^"]+" open/g)).toHaveLength(1);
    const unknown = await get("?cron=nope");
    expect(unknown).not.toMatch(/data-system-cron="[^"]+" open/);
  });

  it("shows no lookup-app banner when the lookup App is missing", async () => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore(),
      githubEnterpriseApi: gheApi(null),
    });
    const html = await (
      await app.request(PATH, { headers: { Cookie: await adminCookie() } })
    ).text();
    expect(html).not.toContain("lookup-app-missing");
    expect(html).not.toContain("until the GitHub lookup App");
  });

  it("renders inside the shared settings layout with System crons active (SGL-3.2)", async () => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore(),
      githubEnterpriseApi: gheApi({ slug: "lookup-app" }),
    });
    const html = await (
      await app.request(PATH, { headers: { Cookie: await adminCookie() } })
    ).text();
    expect(html).toContain('class="settings-sidebar"');
    expect(html).toContain(
      `<a class="settings-nav-link" href="${PATH}" aria-current="page">System crons</a>`,
    );
    expect(html).not.toContain('href="/admin/settings/notifications"');
    expect(html).toContain('<div class="settings-nav-label">Account</div>');
    expect(html).not.toContain(
      '<div class="settings-nav-label">Personal</div>',
    );
    // The sidebar replaces the ad hoc header cross-link and page header.
    expect(html).not.toContain("GitHub Enterprise settings</a>");
    expect(html).not.toContain('class="page-header"');
  });

  it("shows no banner when the GHE API is not wired", async () => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore(),
    });
    const html = await (
      await app.request(PATH, { headers: { Cookie: await adminCookie() } })
    ).text();
    expect(html).not.toContain("lookup-app-missing");
  });

  it("renders degraded (200) when the task store is unconfigured", async () => {
    const app = createCodingTestApp(makeCodingMockDeps());
    const res = await app.request(PATH, {
      headers: { Cookie: await adminCookie() },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("task store is not configured");
  });

  it("is not found for non-admins and rejects unauthenticated callers", async () => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore(),
      githubEnterpriseApi: gheApi(null),
    });
    const member = `admin_session=${await makeSessionCookie(undefined, "u2", "member@example.com", false)}`;
    expect(
      (await app.request(PATH, { headers: { Cookie: member } })).status,
    ).toBe(404);
    expect(
      (
        await app.request(`${PATH}/dep-audit/disable${Q}`, {
          ...form({}),
          headers: { Cookie: member },
        })
      ).status,
    ).toBe(404);
    const anon = await app.request(PATH, { redirect: "manual" });
    expect(anon.status).toBe(401);
  });
});

describe("POST toggle and template edit", () => {
  it("disables then enables a definition through the task-store, redirecting with a notice", async () => {
    const store = makeStore();
    const app = createCodingTestApp({ ...makeCodingMockDeps(), ...store });
    const headers = { Cookie: await adminCookie() };
    const off = await app.request(`${PATH}/dep-audit/disable${Q}`, {
      method: "POST",
      headers,
    });
    expect(off.status).toBe(302);
    expect(off.headers.get("location")).toBe(
      `${PATH}?account=acct-a&cron=dep-audit&notice=disabled`,
    );
    expect(store.crons[0]?.enabled).toBe(false);
    const on = await app.request(`${PATH}/dep-audit/enable${Q}`, {
      method: "POST",
      headers,
    });
    expect(on.headers.get("location")).toBe(
      `${PATH}?account=acct-a&cron=dep-audit&notice=enabled`,
    );
    expect(store.crons[0]?.enabled).toBe(true);
  });

  // Templates are platform-owned (the task store 422s edits to a default's
  // templates), so the form must never forward them; only scope is saved.
  it("saves scope only, never forwarding template fields, and shows the flash", async () => {
    const store = makeStore();
    const app = createCodingTestApp({ ...makeCodingMockDeps(), ...store });
    const cookie = await adminCookie();
    const res = await app.request(`${PATH}/dep-audit${Q}`, {
      ...form({
        titleTemplate: "New {repo}",
        descriptionTemplate: "Do {repo}",
        repoScope: "all",
      }),
      headers: {
        Cookie: cookie,
        "Content-Type": "application/x-www-form-urlencoded",
      },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `${PATH}?account=acct-a&cron=dep-audit&notice=saved`,
    );
    expect(store.crons[0]?.titleTemplate).not.toBe("New {repo}");
    expect(store.calls.some((c) => c.includes("Template"))).toBe(false);
    const page = await (
      await app.request(`${PATH}?account=acct-a&cron=dep-audit&notice=saved`, {
        headers: { Cookie: cookie },
      })
    ).text();
    expect(page).toContain("Scope saved.");
    expect(page).toMatch(/data-system-cron="dep-audit" open>/);
  });

  it("redirects with an error code when the definition is missing or the store is unavailable", async () => {
    const store = makeStore();
    const app = createCodingTestApp({ ...makeCodingMockDeps(), ...store });
    const headers = { Cookie: await adminCookie() };
    const missing = await app.request(`${PATH}/nope/enable${Q}`, {
      method: "POST",
      headers,
    });
    expect(missing.headers.get("location")).toBe(
      `${PATH}?account=acct-a&error=not_found`,
    );
    const bare = createCodingTestApp(makeCodingMockDeps());
    const res = await bare.request(`${PATH}/dep-audit/enable${Q}`, {
      method: "POST",
      headers,
    });
    expect(res.headers.get("location")).toBe(
      `${PATH}?account=acct-a&error=task_store_unavailable`,
    );
  });
});

describe("Recent runs (SCR-1.10)", () => {
  const trig = (scheduledFor: string, taskCount: number) => ({
    scheduledFor,
    claimedAt: scheduledFor,
    taskCount,
  });
  const get = async (
    store: ReturnType<typeof makeStore> & SystemCronsFetchers,
  ) => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...store,
      githubEnterpriseApi: gheApi({ slug: "lookup-app" }),
    });
    return app.request(PATH, { headers: { Cookie: await adminCookie() } });
  };

  it("lists the last 5 triggers newest first with time and task count", async () => {
    const asked: Array<[string, number]> = [];
    const res = await get({
      ...makeStore(),
      fetchSystemCronTriggers: async (id: string, limit: number) => {
        asked.push([id, limit]);
        return {
          triggers: [
            trig("2026-11-01T09:00:00.000Z", 1),
            trig("2026-11-08T09:00:00.000Z", 3),
          ],
        };
      },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(asked).toEqual([["dep-audit", 5]]);
    expect(html).toContain('data-recent-runs="list"');
    const newer = html.indexOf("2026-11-08 09:00 UTC — 3 tasks created");
    const older = html.indexOf("2026-11-01 09:00 UTC — 1 task created");
    expect(newer).toBeGreaterThan(-1);
    expect(older).toBeGreaterThan(newer);
  });

  it("shows an empty state when the cron has never fired", async () => {
    const html = await (
      await get({
        ...makeStore(),
        fetchSystemCronTriggers: async () => ({ triggers: [] }),
      })
    ).text();
    expect(html).toContain('data-recent-runs="empty"');
    expect(html).toContain("has not fired yet");
  });

  it("renders an inline note for a failed fetch without breaking the page", async () => {
    const store = makeStore([
      makeCron(),
      makeCron({ id: "docs-sweep", name: "Docs sweep" }),
    ]);
    const res = await get({
      ...store,
      fetchSystemCronTriggers: async (id: string) => {
        if (id === "dep-audit") throw new Error("task-store 500");
        return { triggers: [trig("2026-11-08T09:00:00.000Z", 2)] };
      },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-recent-runs="error"');
    expect(html).toContain("Recent runs are unavailable");
    expect(html).toContain("2026-11-08 09:00 UTC — 2 tasks created");
    expect(html).toContain("Docs sweep");
  });
});

describe("Repo selection (CRS-1.3)", () => {
  const lookup = (
    repos = [
      { fullName: "acme/web", archived: false },
      { fullName: "acme/old", archived: true },
    ],
    configured = true,
  ) => ({ listRepositories: async () => ({ configured, repos }) });
  const post = async (
    app: ReturnType<typeof createCodingTestApp>,
    fields: URLSearchParams,
  ) =>
    app.request(`${PATH}/dep-audit${Q}`, {
      method: "POST",
      headers: {
        Cookie: await adminCookie(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: fields.toString(),
    });
  const base = {
    titleTemplate: "T {repo}",
    descriptionTemplate: "D {repo}",
  };

  it("renders radios, a searchable checklist and an 'All' default summary", async () => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore(),
      githubLookup: lookup(),
      githubEnterpriseApi: gheApi({ slug: "l" }),
    });
    const html = await (
      await app.request(PATH, { headers: { Cookie: await adminCookie() } })
    ).text();
    expect(html).toContain('name="repoScope" value="all" checked');
    expect(html).toContain('name="repoScope" value="selected"');
    expect(html).toContain("data-repo-search");
    expect(html).toContain('value="acme/web"');
    expect(html).toContain("archived");
    expect(html).toContain(">All repositories</span>");
  });

  it("shows the N-repos summary, and flags selected repos missing from the listing", async () => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore([
        makeCron({
          repoScope: "selected",
          repos: ["acme/web", "acme/gone<x>"],
        }),
      ]),
      githubLookup: lookup(),
    });
    const html = await (
      await app.request(PATH, { headers: { Cookie: await adminCookie() } })
    ).text();
    expect(html).toContain(">2 repos</span>");
    expect(html).toContain('value="selected" checked');
    expect(html).toContain('value="acme/gone&lt;x&gt;" checked');
    expect(html).not.toContain("acme/gone<x>");
    expect(html).toContain('data-repo-flag="missing"');
    expect(html).toContain('value="acme/web" checked');
  });

  describe("without the lookup App (agent-sourced list)", () => {
    const render = async (
      coveredRepos: (accountId: string) => Promise<string[]>,
      selected: string[] = ["acme/web"],
      configured = false,
    ) => {
      const app = createCodingTestApp({
        ...makeCodingMockDeps(),
        ...makeStore([makeCron({ repoScope: "selected", repos: selected })]),
        githubLookup: lookup([], configured),
        coveredRepos,
        githubEnterpriseApi: gheApi(null),
      });
      const res = await app.request(PATH, {
        headers: { Cookie: await adminCookie() },
      });
      expect(res.status).toBe(200);
      return res.text();
    };

    it("lists agent repos with a quiet source line and no banner or unavailable note", async () => {
      const html = await render(async () => ["acme/web", "acme/api"]);
      expect(html).not.toContain("lookup-app-missing");
      expect(html).not.toContain('data-repo-list="unavailable"');
      expect(html).not.toContain("until the GitHub lookup App");
      expect(html).toContain('data-repo-list="agents"');
      expect(html).toContain("comes from this account's agents");
      expect(html).toContain('value="acme/web" checked');
      expect(html).toContain('value="acme/api"');
      expect(html).not.toContain('data-repo-flag="missing"');
    });

    it("says so in plain words when no agent qualifies", async () => {
      const html = await render(async () => [], []);
      expect(html).toContain('data-repo-list="no-agents"');
      expect(html).toContain("No agent in this account");
    });

    it("keeps a saved repo no agent covers visible and flagged", async () => {
      const html = await render(async () => ["acme/api"], ["acme/gone"]);
      expect(html).toContain('value="acme/gone" checked');
      expect(html).toContain('data-repo-flag="missing"');
      expect(html).toContain("no agent covers this repo");
    });

    it("passes the page's account id to the covered-repos resolver", async () => {
      const seen: string[] = [];
      await render(async (id) => {
        seen.push(id);
        return [];
      });
      expect(seen.length).toBeGreaterThan(0);
      expect(new Set(seen).size).toBe(1);
      expect(seen[0]).toBeTruthy();
    });
  });

  it("saves 'selected' with the checked repos and 'all' clearing them", async () => {
    const store = makeStore();
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...store,
      githubLookup: lookup(),
    });
    const sel = new URLSearchParams(base);
    sel.set("repoScope", "selected");
    sel.append("repos", "acme/web");
    sel.append("repos", "acme/old");
    const r1 = await post(app, sel);
    expect(r1.status).toBe(302);
    expect(store.crons[0]?.repoScope).toBe("selected");
    expect(store.crons[0]?.repos).toEqual(["acme/web", "acme/old"]);
    const all = new URLSearchParams(base);
    all.set("repoScope", "all");
    all.append("repos", "acme/web");
    expect((await post(app, all)).status).toBe(302);
    expect(store.crons[0]?.repoScope).toBe("all");
    expect(store.crons[0]?.repos).toEqual([]);
  });

  it("shows the service's 422 for 'selected' with nothing checked, keeping the draft", async () => {
    const store = makeStore();
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...store,
      githubLookup: lookup(),
    });
    const f = new URLSearchParams(base);
    f.set("repoScope", "selected");
    const res = await post(app, f);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("Select at least one repository");
    expect(html).toContain('value="selected" checked');
    expect(html).toMatch(
      /<details class="card" name="system-cron" data-system-cron="dep-audit" open>/,
    );
    expect(store.crons[0]?.repoScope).not.toBe("selected");
  });

  it("leaves scope untouched when the form carries no scope field", async () => {
    const store = makeStore([
      makeCron({ builtIn: true, repoScope: "selected", repos: ["acme/web"] }),
    ]);
    const app = createCodingTestApp({ ...makeCodingMockDeps(), ...store });
    expect((await post(app, new URLSearchParams(base))).status).toBe(302);
    expect(store.calls[0]).not.toContain("repoScope");
    expect(store.crons[0]?.repos).toEqual(["acme/web"]);
  });

  describe("lookup cache states (GLC-3.2)", () => {
    const repos = [{ fullName: "acme/web", archived: false }];
    const render = async (result: object | Error) => {
      const app = createCodingTestApp({
        ...makeCodingMockDeps(),
        ...makeStore([
          makeCron({ repoScope: "selected", repos: ["acme/web"] }),
        ]),
        githubLookup: {
          listRepositories: async () => {
            if (result instanceof Error) throw result;
            return result as never;
          },
        },
        githubEnterpriseApi: gheApi({}),
      });
      return (
        await app.request(PATH, { headers: { Cookie: await adminCookie() } })
      ).text();
    };

    it("renders a syncing listing partially with progress", async () => {
      const html = await render({
        configured: true,
        repos,
        syncState: "syncing",
        progress: { reposSeen: 1, totalCount: 5 },
      });
      expect(html).toContain('data-repo-list="syncing"');
      expect(html).toContain("1 of 5");
      expect(html).toContain('value="acme/web" checked');
    });

    it("renders a stale listing with its age", async () => {
      const html = await render({
        configured: true,
        repos,
        syncState: "stale",
        fetchedAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
      });
      expect(html).toContain('data-repo-list="stale"');
      expect(html).toContain("synced 3h ago");
      expect(html).toContain("acme/web");
    });

    it("shows an explicit failed state when the lookup rejects or fails empty", async () => {
      for (const r of [
        new Error("boom"),
        { configured: true, repos: [], syncState: "failed" },
      ]) {
        const html = await render(r);
        expect(html).toContain('data-repo-list="failed"');
        expect(html).not.toContain('data-repo-list="unavailable"');
        expect(html).toContain('value="acme/web" checked');
      }
    });

    it("keeps the unconfigured state distinct from a failed refresh", async () => {
      const html = await render({ configured: false, repos: [] });
      expect(html).not.toContain('data-repo-list="unavailable"');
      expect(html).not.toContain('data-repo-list="failed"');
    });

    it("renders the older platform shape (no new fields) unchanged", async () => {
      const html = await render({ configured: true, repos });
      expect(html).not.toContain("data-repo-list=");
      expect(html).toContain("acme/web");
    });
  });
});

describe("per-repo run history (PCR-5.1)", () => {
  const run = (over: Record<string, unknown> = {}) => ({
    repo: "acme/api",
    outcome: "ok",
    finishedAt: "2026-11-27T06:04:00.000Z",
    commitSha: "9fceb02d0ae598e95dc970b74767f19372d61af8",
    metrics: { scanned: 12, auto: 2 },
    machineState: { secret: "SENTINEL-MACHINE-STATE" },
    ...over,
  });

  async function render(runs: Record<string, unknown>, repos: string[]) {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore([makeCron({ repoScope: "selected", repos })]),
      fetchLatestCronRunsByRepo: async () => ({
        runs: Object.values(runs) as never[],
      }),
      githubEnterpriseApi: gheApi({ slug: "lookup-app" }),
    });
    const res = await app.request(PATH, {
      headers: { Cookie: await adminCookie() },
    });
    expect(res.status).toBe(200);
    return res.text();
  }

  it("renders one row per in-scope repo: last run, never run, and failed marker", async () => {
    const html = await render(
      {
        "acme/api": run(),
        "acme/web": run({ repo: "acme/web", outcome: "failed" }),
      },
      ["acme/api", "acme/web", "acme/new"],
    );
    expect(html.match(/data-repo-run="/g)?.length).toBe(3);
    expect(html).toMatch(/data-repo-run="acme\/api" data-state="ran"/);
    expect(html).toContain("2026-11-27 06:04 UTC");
    expect(html).toContain("9fceb02");
    expect(html).toContain("auto 2 · scanned 12");
    expect(html).toMatch(
      /data-repo-run="acme\/new" data-state="never"[^>]* hidden[\s\S]*?never run/,
    );
    expect(html).toMatch(/<div data-repo-history="table"/);
    expect(html).not.toContain("<details data-repo-history");
    expect(html).toContain(
      "Run history by repository — 1 ran · 1 failed · 1 never run",
    );
    expect(html).not.toMatch(
      /data-state="(ran|failed|unavailable)"[^>]* hidden/,
    );
    expect(html.indexOf('data-repo-run="acme/new"')).toBeGreaterThan(
      html.indexOf('data-repo-run="acme/web"'),
    );
    expect(html).toMatch(
      /data-repo-run="acme\/web" data-state="failed"[\s\S]*?data-run-failed/,
    );
  });

  it("renders per-card history controls with default Has run + newest first", async () => {
    const html = await render({ "acme/api": run() }, ["acme/api", "acme/new"]);
    expect(html.match(/data-history-controls/g)?.length).toBe(1);
    const controls = html.match(
      /<div data-history-controls[\s\S]*?<\/div>/,
    )?.[0] as string;
    expect(controls).toContain('type="search"');
    expect(controls).toContain("data-history-search");
    expect(controls).toMatch(/data-history-outcome[^>]*>/);
    expect(controls).toMatch(/data-history-sort[^>]*>/);
    expect(controls).toMatch(/<option value="has" selected>Has run<\/option>/);
    expect(controls).toMatch(/<option value="newest" selected>/);
    for (const label of [
      "Failed",
      "No-op",
      "Never run",
      "All",
      "Last run oldest",
      "Repository A-Z",
      "Outcome failed-first",
    ])
      expect(controls).toContain(`>${label}</option>`);
    expect(controls.match(/ selected>/g)?.length).toBe(2);
    // controls render inline in the card, before the table
    expect(html).toMatch(
      /<div data-repo-history="table"[\s\S]*?data-history-controls[\s\S]*?<table/,
    );
  });

  it("scopes controls to each card and ships the handler script", async () => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore([
        makeCron({ id: "a", repoScope: "selected", repos: ["acme/api"] }),
        makeCron({ id: "b", repoScope: "selected", repos: ["acme/web"] }),
      ]),
      fetchLatestCronRunsByRepo: async () => ({ runs: [] }),
      githubEnterpriseApi: gheApi({ slug: "lookup-app" }),
    });
    const res = await app.request(PATH, {
      headers: { Cookie: await adminCookie() },
    });
    const html = await res.text();
    expect(html.match(/<div data-history-controls/g)?.length).toBe(2);
    expect(html.match(/<div data-repo-history="table"/g)?.length).toBe(2);
    expect(html).toContain("closest('[data-repo-history]')");
    expect(html).toContain("data-history-search");
    expect(html).toContain("data-history-outcome");
    expect(html).toContain("data-history-sort");
    // never rows stay server-hidden so no-JS default matches Has run
    expect(html).toMatch(/data-state="never"[^>]* hidden/);
  });

  it("never renders machineState content", async () => {
    const html = await render({ "acme/api": run() }, ["acme/api"]);
    expect(html).toContain('data-repo-run="acme/api"');
    expect(html).not.toContain("SENTINEL-MACHINE-STATE");
    expect(html).not.toContain("machineState");
  });

  it("marks a repo unavailable when its fetch fails, without failing the page", async () => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore([makeCron({ repoScope: "selected", repos: ["acme/api"] })]),
      fetchLatestCronRunsByRepo: async () => {
        throw new Error("boom");
      },
    });
    const res = await app.request(PATH, {
      headers: { Cookie: await adminCookie() },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/data-state="unavailable"/);
  });

  it("makes one history call per cron regardless of repo count, none for disabled never-run", async () => {
    const calls: string[] = [];
    const repos = Array.from({ length: 25 }, (_, i) => `acme/r${i}`);
    const crons = [
      makeCron({ id: "a", repoScope: "selected", repos }),
      makeCron({ id: "b", repoScope: "selected", repos }),
      makeCron({ id: "c", enabled: false, repoScope: "selected", repos }),
    ];
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore(crons),
      fetchSystemCronTriggers: async () => ({ triggers: [] }),
      fetchLatestCronRunsByRepo: async (id: string) => {
        calls.push(id);
        return { runs: [] };
      },
      githubEnterpriseApi: gheApi({ slug: "lookup-app" }),
    });
    const res = await app.request(PATH, {
      headers: { Cookie: await adminCookie() },
    });
    expect(res.status).toBe(200);
    expect(calls.sort()).toEqual(["a", "b"]);
    const html = await res.text();
    expect(html.match(/data-state="never"/g)?.length).toBe(75);
    expect(html).toContain("No runs yet — 25 repositories in scope");
  });

  it("a failed fetch for one cron falls back inline without affecting others", async () => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore([
        makeCron({ id: "a", repoScope: "selected", repos: ["acme/api"] }),
        makeCron({ id: "b", repoScope: "selected", repos: ["acme/web"] }),
      ]),
      fetchLatestCronRunsByRepo: async (id: string) => {
        if (id === "a") throw new Error("boom");
        return { runs: [] };
      },
      githubEnterpriseApi: gheApi({ slug: "lookup-app" }),
    });
    const res = await app.request(PATH, {
      headers: { Cookie: await adminCookie() },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/data-repo-run="acme\/api" data-state="unavailable"/);
    expect(html).toMatch(/data-repo-run="acme\/web" data-state="never"/);
  });
});

describe("system cron info tooltip (SCU-2.1)", () => {
  async function getHtml(seed: SystemCronItem[]) {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore(seed),
      githubEnterpriseApi: gheApi({ slug: "lookup-app" }),
    });
    const res = await app.request(PATH, {
      headers: { Cookie: await adminCookie() },
    });
    expect(res.status).toBe(200);
    return res.text();
  }

  it("renders an info button, popover and docs link for every default cron", async () => {
    const ids = Object.keys(SYSTEM_CRON_DOCS);
    const html = await getHtml(
      ids.map((id) => makeCron({ id, name: `Cron ${id}` })),
    );
    for (const id of ids) {
      const doc = SYSTEM_CRON_DOCS[id];
      expect(html).toMatch(
        new RegExp(
          `<button type="button"[^>]*aria-describedby="cron-info-${id}"`,
        ),
      );
      expect(html).toContain(`id="cron-info-${id}"`);
      expect(html).toContain(doc?.summary.replace(/'/g, "&#39;") ?? "");
      expect(html).toContain(
        `href="https://shipwrightharness.com/docs/system-crons/#${id}" target="_blank" rel="noopener"`,
      );
    }
    expect(html).toContain("Learn more");
    expect(html).toContain('role="tooltip"');
    expect(html).not.toContain("data-cron-info");
    expect(html).not.toContain("<style data-cron-info-style>");
  });

  it("renders no icon and no error for an unknown cron id", async () => {
    const html = await getHtml([makeCron()]);
    expect(html).toContain("Dependency audit");
    expect(html).not.toContain('id="cron-info-');
    expect(html).not.toContain("cron-info-dep-audit");
    expect(html).not.toContain(`class="alert alert-error"`);
  });
});

describe("system cron settings help tooltips (admin-ui-tooltips-8.1)", () => {
  const IDS = [
    "cron-built-in",
    "cron-custom",
    "cron-schedule",
    "cron-scope",
    "cron-repositories",
    "cron-max-open-tasks",
    "cron-title-template",
    "cron-description-template",
    "cron-repo-archived",
    "cron-repo-not-listed",
    "cron-recent-runs",
    "cron-run-outcome",
    "cron-run-commit",
    "cron-run-metrics",
  ];
  async function getHtml(seed: SystemCronItem[]) {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore(seed),
      githubEnterpriseApi: gheApi({ slug: "lookup-app" }),
    });
    const res = await app.request(PATH, {
      headers: { Cookie: await adminCookie() },
    });
    return res.text();
  }

  it("outputs each help tooltip exactly once however many crons are listed", async () => {
    const html = await getHtml([
      makeCron({ id: "a", name: "A" }),
      makeCron({ id: "b", name: "B" }),
      makeCron({ id: "c", name: "C" }),
    ]);
    for (const id of IDS) {
      expect(html.split(`id="help-${id}"`).length - 1).toBe(1);
    }
  });

  it("outputs no help tooltips when there are no crons", async () => {
    const html = await getHtml([]);
    expect(html).not.toContain('id="help-cron-');
  });

  it("renders the page's own help tooltip once under the title, with or without crons", async () => {
    const summary = lookupHelp("system-crons")?.summary ?? "";
    expect(summary.length).toBeGreaterThan(0);
    for (const seed of [
      [],
      [makeCron({ id: "a", name: "A" }), makeCron({ id: "b", name: "B" })],
    ]) {
      const html = await getHtml(seed);
      expect(html.split('id="help-system-crons"').length - 1).toBe(1);
      expect(html).toContain('aria-label="About System crons"');
      expect(html).toContain(summary);
      expect(html).toContain(`${HELP_GLOSSARY_URL}#system-crons`);
      // Directly after the layout's H1, ahead of the cards.
      expect(html.indexOf("data-page-help")).toBeGreaterThan(
        html.indexOf("<h1>System crons</h1>"),
      );
      const firstCard = html.indexOf("data-system-cron=");
      if (firstCard !== -1)
        expect(html.indexOf("data-page-help")).toBeLessThan(firstCard);
    }
  });
});

describe("one account at a time (account-consistency-2.2)", () => {
  const A = "acme/a-repo";
  const B = "acme/b-repo";
  function build() {
    const seen: string[] = [];
    const store = makeStore([
      makeCron({ id: "dep-audit", name: "Dep audit A", accountId: "acct-a" }),
      makeCron({ id: "dep-audit-b", name: "Dep audit B", accountId: "acct-b" }),
    ]);
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...store,
      fetchSystemCronTriggers: async (id: string, _l: number, acct: string) => {
        seen.push(`triggers ${id} ${acct}`);
        return { triggers: [] };
      },
      fetchLatestCronRunsByRepo: async (id: string, acct: string) => {
        seen.push(`latest ${id} ${acct}`);
        return { runs: [] };
      },
      githubLookup: {
        listRepositories: async (accountId?: string | null) => {
          seen.push(`repos ${accountId}`);
          return {
            configured: true,
            repos: [
              { fullName: accountId === "acct-a" ? A : B, archived: false },
            ],
          };
        },
      },
    });
    const get = async (path: string) =>
      app.request(path, { headers: { Cookie: await adminCookie() } });
    return { app, store, seen, get };
  }

  it("the persisted account cookie selects the account; 'all' falls back to the first", async () => {
    const { app } = build();
    const cookie = await adminCookie();
    const withAcct = (v: string) =>
      app.request(PATH, {
        headers: { Cookie: `${cookie}; shipwright_account=${v}` },
      });
    const b = await (await withAcct("acct-b")).text();
    expect(b).toContain("Dep audit B");
    expect(b).not.toContain("Dep audit A");
    expect(b).toContain('data-resolved-account="acct-b"');
    const all = await withAcct("all");
    expect(all.status).toBe(200);
    const allHtml = await all.text();
    expect(allHtml).toContain("Dep audit A");
    // The navbar selector shows the account actually rendered, not "All".
    expect(allHtml).toContain('data-resolved-account="acct-a"');
    expect((await withAcct("gone")).status).toBe(200);
  });

  it("defaults to the first account by name and never shows another account's data", async () => {
    const { get, seen } = build();
    const html = await (await get(PATH)).text();
    expect(html).not.toContain('data-testid="account-selector"');
    expect(html).toContain("Dep audit A");
    expect(html).toContain("Acme A");
    expect(html).not.toContain("Dep audit B");
    expect(html).not.toContain("dep-audit-b");
    expect(html).toContain(A);
    expect(html).not.toContain(B);
    expect(seen.sort()).toEqual([
      "latest dep-audit acct-a",
      "repos acct-a",
      "triggers dep-audit acct-a",
    ]);
    expect(html).toContain(`${PATH}/dep-audit/disable?account=acct-a`);
  });

  it("selecting the other account fetches everything for that account", async () => {
    const { get, seen } = build();
    const html = await (await get(`${PATH}?account=acct-b`)).text();
    expect(html).toContain("Dep audit B");
    expect(html).not.toContain("Dep audit A");
    expect(html).toContain(B);
    expect(html).not.toContain(A);
    expect(seen.every((x) => x.endsWith("acct-b"))).toBe(true);
    expect(html).toContain(`${PATH}/dep-audit-b/disable?account=acct-b`);
  });

  it("rejects an unknown account (400); explicit 'all' falls back to the first account", async () => {
    const { get } = build();
    expect((await get(`${PATH}?account=nope`)).status).toBe(400);
    const all = await get(`${PATH}?account=all`);
    expect(all.status).toBe(200);
    expect(await all.text()).toContain("Dep audit A");
  });

  it("returns 503 when the account lookup fails", async () => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore(),
      listAccounts: async () => {
        throw new Error("down");
      },
    });
    const res = await app.request(PATH, {
      headers: { Cookie: await adminCookie() },
    });
    expect(res.status).toBe(503);
  });

  it("rejects a POST against the wrong account without touching the cron", async () => {
    const { app, store } = build();
    const headers = { Cookie: await adminCookie() };
    const res = await app.request(`${PATH}/dep-audit/disable?account=acct-b`, {
      method: "POST",
      headers,
    });
    expect(res.headers.get("location")).toBe(
      `${PATH}?account=acct-b&error=not_found`,
    );
    const edit = await app.request(`${PATH}/dep-audit?account=acct-b`, {
      ...form({ titleTemplate: "x", descriptionTemplate: "y" }),
      headers: {
        ...headers,
        "Content-Type": "application/x-www-form-urlencoded",
      },
    });
    expect(edit.headers.get("location")).toBe(
      `${PATH}?account=acct-b&error=not_found`,
    );
    expect(store.calls.filter((c) => !c.startsWith("list "))).toEqual([]);
    expect(store.crons[0]?.enabled).toBe(true);
  });

  it("requires an account on writes (400) and rejects an unknown one", async () => {
    const { app } = build();
    const headers = { Cookie: await adminCookie() };
    expect(
      (
        await app.request(`${PATH}/dep-audit/disable`, {
          method: "POST",
          headers,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request(`${PATH}/dep-audit/disable?account=nope`, {
          method: "POST",
          headers,
        })
      ).status,
    ).toBe(400);
  });
});

describe("role access to the system crons page (system-crons-per-account 3.1)", () => {
  const ADMIN_EMAIL = "admin@example.com";
  const OWNER = "owner-a@example.com";
  const MEMBER = "member-a@example.com";
  const NOBODY = "nobody@example.com";

  /** Two accounts; every built-in resolves per account, disabled until stored. */
  function build() {
    const enabled = new Set<string>();
    const writes: string[] = [];
    const builtins = ["dep-audit", "docs-sweep"];
    const list = (acct: string) =>
      builtins.map((id) =>
        makeCron({
          id,
          name: id,
          builtIn: true,
          accountId: acct,
          enabled: enabled.has(`${acct}/${id}`),
        }),
      );
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      // The platform filters the settings nav by these memberships.
      accountServices: {
        accounts: {
          getByMemberEmail: async (email: string) =>
            email === OWNER || email === MEMBER
              ? { id: "acct-a", name: "Acme A" }
              : null,
          listWithCounts: async () => [],
          getWithCounts: async () => null,
        },
        members: {
          getByEmail: async (email: string) =>
            email === OWNER
              ? { role: "owner" }
              : email === MEMBER
                ? { role: "member" }
                : null,
          listByAccount: async () => [],
        },
      } as never,
      callerScopeResolver: async (email: string, isAdmin: boolean) => {
        if (isAdmin) return { kind: "all" as const };
        if (email === OWNER)
          return {
            kind: "scoped" as const,
            accountId: "acct-a",
            agentIds: ["agt-a"],
            role: "owner" as const,
          };
        if (email === MEMBER)
          return {
            kind: "scoped" as const,
            accountId: "acct-a",
            agentIds: ["agt-a"],
            role: "member" as const,
          };
        return { kind: "scoped" as const, accountId: null, agentIds: [] };
      },
      fetchSystemCrons: async (acct: string) => ({ systemCrons: list(acct) }),
      setSystemCronEnabled: async (id: string, on: boolean, acct: string) => {
        writes.push(`${on ? "enable" : "disable"} ${id} ${acct}`);
        if (on) enabled.add(`${acct}/${id}`);
        else enabled.delete(`${acct}/${id}`);
        return makeCron({ id, accountId: acct, enabled: on });
      },
      patchSystemCron: async (id: string, patch: unknown, acct: string) => {
        writes.push(`patch ${id} ${acct} ${JSON.stringify(patch)}`);
        return makeCron({ id, accountId: acct });
      },
    });
    const as = async (email: string) =>
      `admin_session=${await makeSessionCookie(undefined, "u", email, email === ADMIN_EMAIL)}`;
    const get = async (email: string, path: string) =>
      app.request(path, { headers: { Cookie: await as(email) } });
    const post = async (email: string, path: string, body?: string) =>
      app.request(path, {
        method: "POST",
        headers: {
          Cookie: await as(email),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body,
      });
    return { get, post, writes };
  }

  it("admin sees every built-in disabled for an account with no rows; enabling affects that account only", async () => {
    const { get, post, writes } = build();
    const html = await (
      await get(ADMIN_EMAIL, `${PATH}?account=acct-b`)
    ).text();
    expect(html).toContain('data-system-cron="dep-audit"');
    expect(html).toContain('data-system-cron="docs-sweep"');
    expect(html).not.toContain(">Enabled</span>");
    expect(html).not.toContain("No system crons are defined");
    expect(html).toContain('data-cron-kind="built-in"');

    const res = await post(
      ADMIN_EMAIL,
      `${PATH}/dep-audit/enable?account=acct-b`,
    );
    expect(res.status).toBe(302);
    expect(writes).toEqual(["enable dep-audit acct-b"]);

    const other = await (
      await get(ADMIN_EMAIL, `${PATH}?account=acct-a`)
    ).text();
    expect(other).not.toContain(">Enabled</span>");
    const same = await (
      await get(ADMIN_EMAIL, `${PATH}?account=acct-b`)
    ).text();
    expect(same).toContain(">Enabled</span>");
  });

  it("an owner sees their own account with no selector, ignoring a requested other account", async () => {
    const { get } = build();
    const html = await (await get(OWNER, `${PATH}?account=acct-b`)).text();
    expect(html).toContain('data-resolved-account="acct-a"');
    expect(html).toContain("Acme A");
    expect(html).not.toContain("Acme B");
    expect(html).not.toContain('data-testid="account-selector"');
    expect(html).toContain(`${PATH}/dep-audit/enable?account=acct-a`);
    expect(html).toContain(`href="${PATH}"`);
  });

  it("an owner enables, disables and saves scope in their own account only", async () => {
    const { post, writes } = build();
    const own = "?account=acct-b"; // another account's id is ignored
    for (const verb of ["enable", "disable"]) {
      const res = await post(OWNER, `${PATH}/dep-audit/${verb}${own}`);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toContain("account=acct-a");
    }
    const save = await post(
      OWNER,
      `${PATH}/dep-audit${own}`,
      "repoScope=selected&repos=acme%2Fa-repo",
    );
    expect(save.status).toBe(302);
    expect(writes).toEqual([
      "enable dep-audit acct-a",
      "disable dep-audit acct-a",
      'patch dep-audit acct-a {"repoScope":"selected","repos":["acme/a-repo"]}',
    ]);
  });

  it("an owner can write without naming an account", async () => {
    const { post, writes } = build();
    const res = await post(OWNER, `${PATH}/docs-sweep/enable`);
    expect(res.status).toBe(302);
    expect(writes).toEqual(["enable docs-sweep acct-a"]);
  });

  for (const [label, email] of [
    ["a non-owner account member", MEMBER],
    ["a user with no account", NOBODY],
  ] as const) {
    it(`${label} gets 404 for the page and every action`, async () => {
      const { get, post, writes } = build();
      expect((await get(email, PATH)).status).toBe(404);
      expect((await get(email, `${PATH}?account=acct-a`)).status).toBe(404);
      for (const path of [
        `${PATH}/dep-audit/enable?account=acct-a`,
        `${PATH}/dep-audit/disable?account=acct-a`,
        `${PATH}/dep-audit?account=acct-a`,
      ])
        expect((await post(email, path, "repoScope=all")).status).toBe(404);
      expect(writes).toEqual([]);
    });
  }

  it("shows the nav item to admins and owners but not to members or no-account users", async () => {
    const { get } = build();
    const link = `href="${PATH}"`;
    expect(await (await get(ADMIN_EMAIL, PATH)).text()).toContain(link);
    expect(await (await get(OWNER, PATH)).text()).toContain(link);
    // The platform hides ownerOnly items from members and no-account users.
    const item = CODING_SETTINGS_NAV_ITEMS.find((i) => i.path === PATH);
    expect(item).toMatchObject({ ownerOnly: true });
    expect(item).not.toHaveProperty("adminOnly", true);
    for (const email of [MEMBER, NOBODY])
      expect(await (await get(email, PATH)).text()).not.toContain(link);
  });

  it("marks built-in and custom crons, each with a tooltip", async () => {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore([
        makeCron({ id: "dep-audit", builtIn: true }),
        makeCron({ id: "mine", name: "Mine" }),
      ]),
    });
    const html = await (
      await app.request(`${PATH}${Q}`, {
        headers: { Cookie: await adminCookie() },
      })
    ).text();
    expect(html).toContain('data-cron-kind="built-in">Built-in</span>');
    expect(html).toContain('data-cron-kind="custom">Custom</span>');
    expect(html).toContain('id="cron-kind-dep-audit"');
    expect(html).toContain('id="cron-kind-mine"');
  });
});

describe("coverage warnings (system-crons 3.2)", () => {
  async function render(
    crons: SystemCronItem[],
    fetchCoveredRepos: (accountId: string) => Promise<string[]>,
  ) {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore(crons),
      fetchCoveredRepos,
      githubEnterpriseApi: gheApi({ slug: "lookup-app" }),
    });
    const res = await app.request(PATH, {
      headers: { Cookie: await adminCookie() },
    });
    expect(res.status).toBe(200);
    return res.text();
  }

  it("warns an enabled cron when no agent is loop-enabled; a disabled one shows none", async () => {
    const html = await render(
      [
        makeCron({ id: "on", enabled: true }),
        makeCron({ id: "off", enabled: false }),
      ],
      async () => [],
    );
    expect(html.match(/data-coverage-warning="no-agents"/g)?.length).toBe(1);
    const on = html.slice(html.indexOf('data-system-cron="on"'));
    expect(on.slice(0, on.indexOf('data-system-cron="off"'))).toContain(
      "no-agents",
    );
    expect(html).not.toContain('data-coverage-warning="uncovered-repos"');
  });

  it("names only the uncovered repo in scope", async () => {
    const html = await render(
      [makeCron({ repoScope: "selected", repos: ["acme/api", "acme/new"] })],
      async () => ["acme/api"],
    );
    expect(html).toContain('data-coverage-warning="uncovered-repos"');
    expect(html).toMatch(/<li data-uncovered-repo>acme\/new<\/li>/);
    expect(html).not.toContain("<li data-uncovered-repo>acme/api");
  });

  it("shows no warning when every in-scope repo is covered", async () => {
    const html = await render(
      [makeCron({ repoScope: "selected", repos: ["acme/api"] })],
      async () => ["acme/api"],
    );
    expect(html).not.toContain("data-coverage-warning");
  });

  it("renders the page without warnings when agent data fails to load", async () => {
    const html = await render([makeCron()], async () => {
      throw new Error("boom");
    });
    expect(html).toContain("Dependency audit");
    expect(html).not.toContain("data-coverage-warning");
  });
});

describe("stranded-cron banner and move (system-crons-per-account 3.4)", () => {
  const ADMIN = "admin@example.com";
  const OWNER = "owner-a@example.com";
  const ONE = [{ id: "acct-a", name: "Acme A" }];

  function build(
    accounts: { id: string; name: string }[],
    seed: SystemCronItem[],
  ) {
    const crons = seed.map((c) => ({ ...c }));
    const writes: string[] = [];
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      listAccounts: async () => accounts,
      accountServices: {
        accounts: {
          getByMemberEmail: async (e: string) => (e === OWNER ? ONE[0] : null),
          listWithCounts: async () => [],
          getWithCounts: async () => null,
        },
        members: {
          getByEmail: async (e: string) =>
            e === OWNER ? { role: "owner" } : null,
          listByAccount: async () => [],
        },
      } as never,
      callerScopeResolver: async (_e: string, isAdmin: boolean) =>
        isAdmin
          ? { kind: "all" as const }
          : {
              kind: "scoped" as const,
              accountId: "acct-a",
              agentIds: [],
              role: "owner" as const,
            },
      fetchSystemCrons: async (a: string) => ({
        systemCrons: crons.filter((c) => c.accountId === a),
      }),
      patchSystemCron: async (id: string, p: unknown, a: string) => {
        writes.push(`patch ${id} ${a} ${JSON.stringify(p)}`);
        return {};
      },
      setSystemCronEnabled: async (id: string, on: boolean, a: string) => {
        writes.push(`${on ? "enable" : "disable"} ${id} ${a}`);
        const c = crons.find((x) => x.id === id && x.accountId === a);
        if (c) c.enabled = on;
        else
          crons.push(
            makeCron({ id, accountId: a, enabled: on, builtIn: true }),
          );
        return {};
      },
      createSystemCron: async (b: Record<string, unknown>, a: string) => {
        writes.push(`create ${b.id} ${a}`);
        crons.push(makeCron({ id: b.id as string, accountId: a }));
        return {};
      },
    });
    const as = async (email: string) =>
      `admin_session=${await makeSessionCookie(undefined, "u", email, email === ADMIN)}`;
    return { app, writes, as };
  }
  const stranded = [
    makeCron({
      id: "dep-audit",
      name: "Dependency audit",
      accountId: "default",
    }),
    makeCron({
      id: "patrol",
      name: "Patrol",
      accountId: "default",
      builtIn: true,
      repoScope: "selected",
      repos: ["o/r"],
    }),
  ];

  it("renders for an admin with one named account and an enabled default cron", async () => {
    const { app, as } = build(ONE, stranded);
    const html = await (
      await app.request(PATH, { headers: { Cookie: await as(ADMIN) } })
    ).text();
    expect(html).toContain('data-banner="stranded-crons"');
    expect(html).toContain('data-stranded-cron="dep-audit"');
    expect(html).toContain("Acme A");
    expect(html).toContain('id="help-cron-stranded"');
  });

  it("does not render with two accounts, only the default account, or for an owner", async () => {
    const two = build([...ONE, { id: "acct-b", name: "B" }], stranded);
    expect(
      await (
        await two.app.request(`${PATH}?account=acct-a`, {
          headers: { Cookie: await two.as(ADMIN) },
        })
      ).text(),
    ).not.toContain("stranded-crons");
    const dflt = build([{ id: "default", name: "Default" }], stranded);
    expect(
      await (
        await dflt.app.request(PATH, {
          headers: { Cookie: await dflt.as(ADMIN) },
        })
      ).text(),
    ).not.toContain("stranded-crons");
    const owner = build(ONE, stranded);
    expect(
      await (
        await owner.app.request(PATH, {
          headers: { Cookie: await owner.as(OWNER) },
        })
      ).text(),
    ).not.toContain("stranded-crons");
    const post = await owner.app.request(
      `${PATH}/move-stranded?account=acct-a`,
      {
        ...form({}),
        headers: { ...form({}).headers, Cookie: await owner.as(OWNER) },
      },
    );
    expect(post.status).toBe(404);
    expect(owner.writes).toEqual([]);
  });

  it("confirm moves each cron then a second confirm makes no writes", async () => {
    const { app, writes, as } = build(ONE, stranded);
    const confirm = async () =>
      app.request(`${PATH}/move-stranded?account=acct-a`, {
        ...form({}),
        headers: { ...form({}).headers, Cookie: await as(ADMIN) },
      });
    const first = await confirm();
    expect(first.status).toBe(200);
    expect(await first.text()).toContain("Moved 2");
    expect(writes).toEqual([
      "create dep-audit acct-a",
      "disable dep-audit default",
      'patch patrol acct-a {"repoScope":"selected","repos":["o/r"]}',
      "enable patrol acct-a",
      "disable patrol default",
    ]);
    writes.length = 0;
    const second = await confirm();
    expect(second.status).toBe(200);
    expect(writes).toEqual([]);
  });

  it("reports an already-enabled cron as skipped and leaves it unchanged", async () => {
    const { app, writes, as } = build(ONE, [
      ...stranded,
      makeCron({ id: "patrol", accountId: "acct-a", builtIn: true }),
    ]);
    const res = await app.request(`${PATH}/move-stranded?account=acct-a`, {
      ...form({}),
      headers: { ...form({}).headers, Cookie: await as(ADMIN) },
    });
    const html = await res.text();
    expect(html).toContain("Skipped 1 already present: patrol");
    expect(writes).not.toContain("enable patrol acct-a");
    expect(writes).toContain("create dep-audit acct-a");
  });
});

describe("create, edit and delete custom crons (system-crons-per-account 3.3)", () => {
  const BUILT_IN = "docs-sweep";

  /** In-memory per-account store with the task-store's conflict rules; `overrides` replace deps. */
  function build(overrides: Record<string, unknown> = {}) {
    const crons: SystemCronItem[] = [
      makeCron({ id: BUILT_IN, name: "Docs", builtIn: true }),
      makeCron({
        id: BUILT_IN,
        name: "Docs",
        builtIn: true,
        accountId: "acct-b",
      }),
    ];
    const calls: string[] = [];
    const rejected = (status: number, detail?: string) =>
      Object.assign(new Error(`rejected ${status}`), { status, detail });
    /** Stand-in for the service's 422 messages (the real rules live in task-store). */
    const unprocessable = (b: Record<string, unknown>) => {
      const problems: string[] = [];
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(String(b.id)))
        problems.push("Id must be a lowercase slug.");
      if (String(b.schedule).startsWith("99") || b.schedule === "nope")
        problems.push("Invalid schedule: minute value 99 out of range 0-59.");
      if (!String(b.titleTemplate ?? "").trim())
        problems.push("Title template is required.");
      if (!String(b.descriptionTemplate ?? "").trim())
        problems.push("Description template is required.");
      return problems.length ? rejected(422, problems.join(" ")) : null;
    };
    const store = {
      calls,
      crons,
      fetchSystemCrons: async (accountId: string) => ({
        systemCrons: crons.filter((c) => c.accountId === accountId),
      }),
      createSystemCron: async (
        body: Record<string, unknown>,
        accountId: string,
      ) => {
        calls.push(`create ${JSON.stringify(body)} ${accountId}`);
        const bad = unprocessable(body);
        if (bad) throw bad;
        if (crons.some((c) => c.id === body.id && c.accountId === accountId))
          throw rejected(
            409,
            `Id '${String(body.id)}' is already used in this account.`,
          );
        const cron = { ...body, timezone: "UTC", accountId } as SystemCronItem;
        crons.push(cron);
        return cron;
      },
      patchSystemCron: async (
        id: string,
        patch: Record<string, unknown>,
        accountId: string,
      ) => {
        calls.push(`patch ${id} ${JSON.stringify(patch)} ${accountId}`);
        const bad =
          "schedule" in patch ? unprocessable({ id, ...patch }) : null;
        if (bad) throw bad;
        const c = crons.find((x) => x.id === id && x.accountId === accountId);
        if (!c) return null;
        Object.assign(c, patch);
        return c;
      },
      deleteSystemCron: async (id: string, accountId: string) => {
        calls.push(`delete ${id} ${accountId}`);
        if (id === BUILT_IN) throw rejected(409, "built-in");
        const i = crons.findIndex(
          (x) => x.id === id && x.accountId === accountId,
        );
        if (i < 0) return null;
        crons.splice(i, 1);
        return true;
      },
    };
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...store,
      ...overrides,
    });
    const post = async (path: string, fields: Record<string, string> = {}) =>
      app.request(path, {
        ...form(fields),
        headers: {
          Cookie: await adminCookie(),
          "Content-Type": "application/x-www-form-urlencoded",
        },
      });
    const page = async (acct = "acct-a") =>
      (
        await app.request(`${PATH}?account=${acct}`, {
          headers: { Cookie: await adminCookie() },
        })
      ).text();
    return { store, post, page };
  }

  const valid = {
    id: "weekly-audit",
    name: "Weekly audit",
    schedule: "0 9 * * 1",
    titleTemplate: "Audit: {repo}",
    descriptionTemplate: "Audit {repo}.",
    repoScope: "all",
  };

  it("renders the create form without a timezone field", async () => {
    const { page } = build();
    const html = await page();
    expect(html).toContain("data-create-cron");
    expect(html).toContain(`action="${PATH}/_new?account=acct-a"`);
    for (const f of [
      "id",
      "name",
      "schedule",
      "titleTemplate",
      "descriptionTemplate",
    ])
      expect(html).toContain(`name="${f}"`);
    expect(html).not.toContain('name="timezone"');
  });

  it("creates a disabled custom cron in the page's account only; the same id works in a second account", async () => {
    const { store, post, page } = build();
    const res = await post(`${PATH}/_new?account=acct-a`, valid);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `${PATH}?account=acct-a&cron=weekly-audit&notice=created`,
    );
    const created = store.crons.find(
      (c) => c.id === "weekly-audit" && c.accountId === "acct-a",
    );
    expect(created?.enabled).toBe(false);
    expect(store.calls[0]).not.toContain("timezone");
    expect(await page("acct-a")).toContain('data-system-cron="weekly-audit"');
    expect(await page("acct-b")).not.toContain(
      'data-system-cron="weekly-audit"',
    );
    const second = await post(`${PATH}/_new?account=acct-b`, valid);
    expect(second.status).toBe(302);
    expect(await page("acct-b")).toContain('data-system-cron="weekly-audit"');
    expect(store.crons.filter((c) => c.id === "weekly-audit")).toHaveLength(2);
  });

  const rejects: [string, Record<string, string>, string][] = [
    ["an id already used", { ...valid, id: "dep-audit" }, "already used"],
    [
      "an invalid cron expression",
      { ...valid, schedule: "99 * * * *" },
      "Invalid schedule",
    ],
    [
      "an empty title template",
      { ...valid, titleTemplate: " " },
      "Title template is required",
    ],
    [
      "an empty description template",
      { ...valid, descriptionTemplate: "" },
      "Description template is required",
    ],
    ["an invalid id", { ...valid, id: "Bad Id" }, "Id must be"],
  ];
  for (const [label, fields, message] of rejects) {
    it(`shows an error on the form and creates nothing for ${label}`, async () => {
      const { store, post } = build();
      store.crons.push(makeCron({ id: "dep-audit" }));
      const before = store.crons.length;
      const res = await post(`${PATH}/_new?account=acct-a`, fields);
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toMatch(/data-form-error>[^<]*/);
      expect(html).toContain(message);
      expect(html).toMatch(/data-create-cron open>/);
      expect(store.crons).toHaveLength(before);
    });
  }

  it("keeps what was typed when the form is rejected, and shows a store conflict on the form", async () => {
    const { store, post } = build();
    store.fetchSystemCrons = async () => ({ systemCrons: [] });
    store.crons.push(makeCron({ id: "weekly-audit" }));
    const res = await post(`${PATH}/_new?account=acct-a`, valid);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("already used in this account");
    expect(html).toContain('value="weekly-audit"');
    expect(html).toContain('value="Weekly audit"');
  });

  it("edits a custom cron's schedule and shows it on the card", async () => {
    const { store, post, page } = build();
    await post(`${PATH}/_new?account=acct-a`, valid);
    const res = await post(`${PATH}/weekly-audit?account=acct-a`, {
      ...valid,
      schedule: "30 6 * * *",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("notice=updated");
    expect(store.crons.find((c) => c.id === "weekly-audit")?.schedule).toBe(
      "30 6 * * *",
    );
    expect(await page()).toContain(
      "<code data-summary-schedule>30 6 * * *</code>",
    );
  });

  it("shows the service's message for an invalid edit and saves nothing", async () => {
    const { store, post } = build();
    await post(`${PATH}/_new?account=acct-a`, valid);
    const res = await post(`${PATH}/weekly-audit?account=acct-a`, {
      ...valid,
      schedule: "nope",
      titleTemplate: "",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Invalid schedule");
    expect(store.crons.find((c) => c.id === "weekly-audit")?.schedule).toBe(
      "0 9 * * 1",
    );
  });

  it("shows a store 400's message on the form instead of the generic failure", async () => {
    const { store, post } = build({
      createSystemCron: async () => {
        throw Object.assign(new Error("rejected 400"), {
          status: 400,
          detail: "name must be a non-empty string",
        });
      },
    });
    const res = await post(`${PATH}/_new?account=acct-a`, valid);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("name must be a non-empty string");
    expect(html).toMatch(/data-create-cron open>/);
    expect(store.crons.some((c) => c.id === "weekly-audit")).toBe(false);
  });

  it("never lets a built-in's name, schedule or templates be edited", async () => {
    const { store, post } = build();
    const res = await post(`${PATH}/${BUILT_IN}?account=acct-a`, {
      ...valid,
      repoScope: "all",
    });
    expect(res.status).toBe(302);
    expect(store.calls[0]).toBe(
      `patch ${BUILT_IN} {"repoScope":"all","repos":[]} acct-a`,
    );
  });

  it("deletes a custom cron after a confirm prompt, removing its card", async () => {
    const { store, post, page } = build();
    await post(`${PATH}/_new?account=acct-a`, valid);
    const html = await page();
    expect(html).toContain(
      `action="${PATH}/weekly-audit/delete?account=acct-a"`,
    );
    expect(html).toContain("return confirm(");
    const res = await post(`${PATH}/weekly-audit/delete?account=acct-a`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `${PATH}?account=acct-a&notice=deleted`,
    );
    expect(store.calls).toContain("delete weekly-audit acct-a");
    expect(await page()).not.toContain('data-system-cron="weekly-audit"');
  });

  it("gives built-in cards no delete control and surfaces the service's refusal of a forced delete", async () => {
    const { store, post, page } = build();
    expect(await page()).not.toContain(`/${BUILT_IN}/delete`);
    const res = await post(`${PATH}/${BUILT_IN}/delete?account=acct-a`);
    expect(res.headers.get("location")).toBe(
      `${PATH}?account=acct-a&error=built_in_undeletable`,
    );
    expect(store.calls).toContain(`delete ${BUILT_IN} acct-a`);
  });

  it("will not delete another account's cron", async () => {
    const { store, post } = build();
    await post(`${PATH}/_new?account=acct-b`, valid);
    const res = await post(`${PATH}/weekly-audit/delete?account=acct-a`);
    expect(res.headers.get("location")).toContain("error=not_found");
    expect(
      store.crons.some(
        (c) => c.id === "weekly-audit" && c.accountId === "acct-b",
      ),
    ).toBe(true);
  });

  it("renders a tooltip for each new control exactly once", async () => {
    const { page } = build();
    const html = await page();
    for (const id of ["cron-add", "cron-id", "cron-name", "cron-delete"]) {
      expect(lookupHelp(id)).toBeDefined();
      expect(html.split(`id="help-${id}"`).length - 1).toBe(1);
    }
  });

  it("lets an account owner create, edit and delete in their own account only", async () => {
    const OWNER = "owner-a@example.com";
    const store = build().store;
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...store,
      callerScopeResolver: async (email: string) => ({
        kind: "scoped" as const,
        accountId: email === OWNER ? "acct-a" : null,
        agentIds: [],
        role: "owner" as const,
      }),
    });
    const as = async () =>
      `admin_session=${await makeSessionCookie(undefined, "u", OWNER, false)}`;
    const send = async (path: string, fields: Record<string, string>) =>
      app.request(path, {
        ...form(fields),
        headers: {
          Cookie: await as(),
          "Content-Type": "application/x-www-form-urlencoded",
        },
      });
    const inAcct = (acct: string) =>
      store.crons.find((c) => c.id === "weekly-audit" && c.accountId === acct);

    // Create: a requested other account is ignored; the row lands in acct-a.
    const created = await send(`${PATH}/_new?account=acct-b`, valid);
    expect(created.status).toBe(302);
    expect(created.headers.get("location")).toBe(
      `${PATH}?account=acct-a&cron=weekly-audit&notice=created`,
    );
    expect(inAcct("acct-a")?.enabled).toBe(false);
    expect(inAcct("acct-b")).toBeUndefined();

    // Edit, again naming another account: only acct-a's row changes.
    const edited = await send(`${PATH}/weekly-audit?account=acct-b`, {
      ...valid,
      schedule: "30 6 * * *",
    });
    expect(edited.status).toBe(302);
    expect(edited.headers.get("location")).toContain("notice=updated");
    expect(inAcct("acct-a")?.schedule).toBe("30 6 * * *");

    // Delete: removes acct-a's row only.
    const deleted = await send(
      `${PATH}/weekly-audit/delete?account=acct-b`,
      {},
    );
    expect(deleted.status).toBe(302);
    expect(deleted.headers.get("location")).toBe(
      `${PATH}?account=acct-a&notice=deleted`,
    );
    expect(inAcct("acct-a")).toBeUndefined();

    // Every store write targeted the owner's account, never acct-b.
    expect(store.calls.length).toBe(3);
    for (const call of store.calls) expect(call.endsWith(" acct-a")).toBe(true);
    expect(
      store.crons.filter((c) => c.accountId === "acct-b").map((c) => c.id),
    ).toEqual([BUILT_IN]);
  });
});

describe("failing crons on the page", () => {
  const blocked = (over: Record<string, unknown> = {}) => ({
    repo: "acme/api",
    originRef: "dep-audit",
    blockedReason: "scan failed: provider returned 401",
    blockedAt: "2026-11-20T10:00:00.000Z",
    ...over,
  });

  async function render(extra: Record<string, unknown>) {
    const app = createCodingTestApp({
      ...makeCodingMockDeps(),
      ...makeStore(),
      ...extra,
    });
    const res = await app.request(PATH, {
      headers: { Cookie: await adminCookie() },
    });
    expect(res.status).toBe(200);
    return res.text();
  }

  const latest = (outcome: string, finishedAt: string) => async () => ({
    runs: [
      {
        repo: "acme/api",
        outcome,
        finishedAt,
        commitSha: "abc1234",
        metrics: {},
      },
    ],
  });

  it("shows the failing repo, reason and since, with a badge in the summary", async () => {
    const asked: string[] = [];
    const html = await render({
      fetchBlockedSystemCronTasks: async (accountId: string) => {
        asked.push(accountId);
        return [
          blocked(),
          blocked({ originRef: "other-cron", repo: "acme/zzz" }),
        ];
      },
      fetchLatestCronRunsByRepo: latest("failed", "2026-11-20T10:05:00.000Z"),
    });
    expect(asked).toEqual(["acct-a"]);
    const summary = html.match(
      /data-system-cron="dep-audit"[\s\S]*?<\/summary>/,
    )?.[0] as string;
    expect(summary).toMatch(/data-cron-failing-badge[^>]*>Failing \(1\)</);
    const item = html.match(
      /<li data-cron-failure="acme\/api">[\s\S]*?<\/li>/,
    )?.[0] as string;
    expect(item).toContain("since 2026-11-20 10:00 UTC");
    expect(item).toContain("scan failed: provider returned 401");
    expect(html).not.toContain('data-cron-failure="acme/zzz"');
    expect(html).not.toContain("data-failures-unavailable");
  });

  it("clears the failure after a later successful run", async () => {
    const html = await render({
      fetchBlockedSystemCronTasks: async () => [blocked()],
      fetchLatestCronRunsByRepo: latest("ok", "2026-11-21T10:00:00.000Z"),
    });
    expect(html).toContain('data-system-cron="dep-audit"');
    expect(html).not.toContain("data-cron-failure");
    expect(html).not.toContain("data-cron-failing-badge");
  });

  it("shows nothing once the task is no longer blocked", async () => {
    const html = await render({
      fetchBlockedSystemCronTasks: async () => [],
      fetchLatestCronRunsByRepo: latest("failed", "2026-11-21T10:00:00.000Z"),
    });
    expect(html).not.toContain("data-cron-failure");
    expect(html).not.toContain("data-cron-failing-badge");
  });

  it("keeps showing the failure when run history cannot be loaded", async () => {
    const html = await render({
      fetchBlockedSystemCronTasks: async () => [blocked()],
      fetchLatestCronRunsByRepo: async () => {
        throw new Error("boom");
      },
    });
    expect(html).toContain('data-cron-failure="acme/api"');
  });

  it("warns when failure status cannot be loaded", async () => {
    const html = await render({
      fetchBlockedSystemCronTasks: async () => {
        throw new Error("boom");
      },
    });
    expect(html).toContain("data-failures-unavailable");
    expect(html).toContain('data-system-cron="dep-audit"');
  });

  it("escapes and caps the reason", async () => {
    const html = await render({
      fetchBlockedSystemCronTasks: async () => [
        blocked({
          blockedReason: `<script>alert(1)</script>${"x".repeat(600)}TAIL`,
        }),
      ],
    });
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain("TAIL");
  });
});

describe("max open tasks setting", () => {
  const seed = () =>
    makeStore([
      makeCron({ id: "built", builtIn: true, maxOpenTasks: 7 }),
      makeCron({ id: "mine", builtIn: false, maxOpenTasks: 3 }),
    ]);
  const open = async (store: ReturnType<typeof makeStore>) => {
    const app = createCodingTestApp({ ...makeCodingMockDeps(), ...store });
    const cookie = await adminCookie();
    return {
      get: async () =>
        (await app.request(PATH, { headers: { Cookie: cookie } })).text(),
      post: (id: string, fields: Record<string, string>) =>
        app.request(`${PATH}/${id}${Q}`, {
          method: "POST",
          headers: {
            Cookie: cookie,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams(fields).toString(),
        }),
    };
  };
  const card = (html: string, id: string) =>
    html.split(`data-system-cron="${id}"`)[1]?.split("</details>")[0] ?? "";
  const input = (html: string, id: string) =>
    card(html, id).match(/<input[^>]*name="maxOpenTasks"[^>]*>/)?.[0] ?? "";
  const CUSTOM_FIELDS = {
    name: "Dependency audit",
    schedule: "0 9 * * 1",
    titleTemplate: "Audit: {repo}",
    descriptionTemplate: "Audit {repo} deps.",
    repoScope: "all",
  };

  it("shows each cron's stored value on its card", async () => {
    const html = await (await open(seed())).get();
    expect(input(html, "built")).toContain('value="7"');
    expect(input(html, "mine")).toContain('value="3"');
    expect(card(html, "built")).toContain("Max open tasks per repository");
  });

  it("renders no input when the store reports no value", async () => {
    const html = await (await open(makeStore())).get();
    expect(html).not.toContain('name="maxOpenTasks"');
  });

  it("saves the value of a built-in and of a custom cron", async () => {
    const store = seed();
    const page = await open(store);
    const built = await page.post("built", {
      repoScope: "all",
      maxOpenTasks: "5",
    });
    expect(built.status).toBe(302);
    expect(store.calls).toContain(
      'patch built {"repoScope":"all","repos":[],"maxOpenTasks":5}',
    );
    const mine = await page.post("mine", {
      ...CUSTOM_FIELDS,
      maxOpenTasks: "11",
    });
    expect(mine.status).toBe(302);
    expect(store.crons.map((c) => c.maxOpenTasks)).toEqual([5, 11]);
    const html = await page.get();
    expect(input(html, "built")).toContain('value="5"');
    expect(input(html, "mine")).toContain('value="11"');
  });

  it("leaves the value alone when a post carries no such field", async () => {
    const store = seed();
    await (await open(store)).post("built", { repoScope: "all" });
    expect(store.calls.join()).not.toContain("maxOpenTasks");
    expect(store.crons[0]?.maxOpenTasks).toBe(7);
  });

  it.each([["0"], ["3.5"], ["1e2"], [""], ["abc"]])(
    "shows the store's error for %j and keeps the typed value",
    async (typed) => {
      const store = seed();
      const res = await (await open(store)).post("built", {
        repoScope: "all",
        maxOpenTasks: typed,
      });
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(card(html, "built")).toContain(
        "Max open tasks must be a whole number.",
      );
      expect(input(html, "built")).toContain(`value="${typed}"`);
      expect(store.crons[0]?.maxOpenTasks).toBe(7);
    },
  );
});
