/**
 * admin/src/coding/task-store-ui-fetchers.unit.test.ts
 *
 * The UI adapter turns the admin UI's optional view-scope account id into the
 * AccountScope the task-store fetchers require. Every wrapper is driven over a
 * recording fetch: an account user's id must reach the task store as
 * `?accountId=`, and no id (the platform admin's all-accounts view) must send
 * none.
 */

import { describe, expect, it } from "bun:test";
import { createTaskStoreFetchers } from "./task-store-fetchers.ts";
import { uiTaskStoreFetchers } from "./task-store-ui-fetchers.ts";

type Ui = ReturnType<typeof uiTaskStoreFetchers>;

function make() {
  const urls: URL[] = [];
  const ui = uiTaskStoreFetchers(
    createTaskStoreFetchers({
      url: "http://task-store.test",
      adminToken: "admin-tok",
      fetch: async (input) => {
        urls.push(new URL(String(input)));
        return new Response(JSON.stringify({}), { status: 200 });
      },
    }),
  );
  return { ui, urls };
}

const params = () => new URLSearchParams({ limit: "5" });

/** One call per wrapper, each passing `accountId` as its last argument. */
const CALLS: Record<
  keyof Ui,
  (ui: Ui, accountId?: string) => Promise<unknown>
> = {
  fetchTaskStoreTasks: (ui, a) => ui.fetchTaskStoreTasks(params(), a),
  fetchTaskStoreTask: (ui, a) => ui.fetchTaskStoreTask("t-1", a),
  releaseTask: (ui, a) => ui.releaseTask("t-1", a),
  createTask: (ui, a) => ui.createTask({ title: "x" }, a),
  patchTask: (ui, a) => ui.patchTask("t-1", { status: "ready" }, a),
  fetchDistinctTaskValues: (ui, a) => ui.fetchDistinctTaskValues(a),
  fetchTaskStorePrs: (ui, a) => ui.fetchTaskStorePrs(params(), a),
  fetchTaskStorePrById: (ui, a) => ui.fetchTaskStorePrById("pr-1", a),
  fetchVerificationChecks: (ui, a) => ui.fetchVerificationChecks(params(), a),
  fetchTaskStoreSessions: (ui, a) => ui.fetchTaskStoreSessions(params(), a),
  fetchTaskStoreSession: (ui, a) => ui.fetchTaskStoreSession("s-1", a),
  patchTaskStoreSession: (ui, a) =>
    ui.patchTaskStoreSession("s-1", { owner: "o" }, a),
  fetchSystemCrons: (ui, a) => ui.fetchSystemCrons(a),
  fetchSystemCronTriggers: (ui, a) => ui.fetchSystemCronTriggers("c-1", 5, a),
  fetchBlockedSystemCronTasks: (ui, a) => ui.fetchBlockedSystemCronTasks(a),
  fetchLatestCronRunsByRepo: (ui, a) => ui.fetchLatestCronRunsByRepo("c-1", a),
  patchSystemCron: (ui, a) => ui.patchSystemCron("c-1", { enabled: true }, a),
  createSystemCron: (ui, a) => ui.createSystemCron({ name: "x" }, a),
  deleteSystemCron: (ui, a) => ui.deleteSystemCron("c-1", a),
  setSystemCronEnabled: (ui, a) => ui.setSystemCronEnabled("c-1", true, a),
};

/** Runs one wrapper; response parsing is not under test, only the request. */
async function urlsFor(name: keyof Ui, accountId?: string): Promise<URL[]> {
  const { ui, urls } = make();
  await CALLS[name](ui, accountId).catch(() => {});
  return urls;
}

describe("uiTaskStoreFetchers — account id reaches the task store", () => {
  it("covers every wrapper", () => {
    expect(Object.keys(CALLS).sort()).toEqual(Object.keys(make().ui).sort());
  });

  for (const name of Object.keys(CALLS) as (keyof Ui)[]) {
    it(`${name} forwards accountId=acct-a, and none without an id`, async () => {
      const scoped = await urlsFor(name, "acct-a");
      expect(scoped.length).toBeGreaterThan(0);
      for (const url of scoped) {
        expect([url.pathname, url.searchParams.get("accountId")]).toEqual([
          url.pathname,
          "acct-a",
        ]);
      }

      const all = await urlsFor(name);
      expect(all.length).toBeGreaterThan(0);
      for (const url of all) {
        expect([url.pathname, url.searchParams.has("accountId")]).toEqual([
          url.pathname,
          false,
        ]);
      }
    });
  }
});
