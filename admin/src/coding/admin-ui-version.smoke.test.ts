/**
 * admin/src/coding/admin-ui-version.smoke.test.ts
 * GET /admin/version via app.request() against the composed coding admin app;
 * the SHIPWRIGHT_VERSIONS payload is injected through deps.
 */

import { describe, expect, it } from "bun:test";
import { makeSessionCookie } from "@app-vitals/agent-admin/testing";
import {
  createCodingTestApp,
  makeCodingMockDeps,
} from "./admin-ui-coding.fixtures.ts";
import { CODING_SETTINGS_NAV_ITEMS } from "./coding-settings-nav.ts";

const PATH = "/admin/version";
const cookie = async () => `admin_session=${await makeSessionCookie()}`;

function appWith(shipwrightVersions?: string) {
  return createCodingTestApp({
    ...makeCodingMockDeps(),
    settingsNavItems: CODING_SETTINGS_NAV_ITEMS,
    ...(shipwrightVersions === undefined ? {} : { shipwrightVersions }),
  });
}

const get = async (app: ReturnType<typeof appWith>) =>
  app.request(PATH, { headers: { cookie: await cookie() } });

describe("GET /admin/version", () => {
  it("rejects an unauthenticated request", async () => {
    const res = await appWith("{}").request(PATH);
    expect(res.status).not.toBe(200);
  });

  it("renders the chart version and every image tag", async () => {
    const res = await get(
      appWith(
        JSON.stringify({
          chart: "9.8.7",
          images: {
            agent: "sha-aaa",
            admin: "sha-bbb",
            agentTypes: { coding: "sha-ccc" },
          },
        }),
      ),
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    for (const s of [
      "9.8.7",
      "agent",
      "sha-aaa",
      "admin",
      "sha-bbb",
      "coding",
      "sha-ccc",
    ])
      expect(body).toContain(s);
    expect(body).not.toContain("Version info not available");
  });

  it("escapes payload values", async () => {
    const res = await get(
      appWith(
        JSON.stringify({
          chart: "<script>alert(1)</script>",
          images: { "<b>x</b>": "<i>t</i>" },
        }),
      ),
    );
    const body = await res.text();
    expect(body).not.toContain("<script>alert(1)");
    expect(body).not.toContain("<b>x</b>");
    expect(body).toContain("&lt;script&gt;");
  });

  it("renders not-available with 200 when unset", async () => {
    const res = await get(appWith());
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Version info not available");
  });

  it("renders not-available with 200 when malformed", async () => {
    const res = await get(appWith("{nope"));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Version info not available");
  });

  it("is not linked from the navbar or settings nav", async () => {
    expect(JSON.stringify(CODING_SETTINGS_NAV_ITEMS)).not.toContain(PATH);
    const res = await get(appWith('{"chart":"1","images":{}}'));
    const body = await res.text();
    expect(body).not.toContain(`href="${PATH}"`);
    const home = await appWith().request("/admin/prs", {
      headers: { cookie: await cookie() },
    });
    expect(await home.text()).not.toContain(PATH);
  });
});
