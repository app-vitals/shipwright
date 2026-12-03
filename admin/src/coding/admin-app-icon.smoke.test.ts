/**
 * admin/src/coding/admin-app-icon.smoke.test.ts
 * Smoke tests for Shipwright's admin branding: the six PWA icon routes serve
 * the committed Shipwright icon PNGs, and the page head/header carry the
 * favicon link and logo. The UI deps come from the real coding extension's
 * services().ui contribution, so a regression in the wiring is caught here.
 *
 * Uses app.request() — no real server, no real DB.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import type { AdminExtensionContext } from "@app-vitals/agent-admin/admin-extension";
import { createAdminUIApp } from "@app-vitals/agent-admin/admin-ui";
import {
  AGENT_ID,
  makeSessionCookie,
} from "@app-vitals/agent-admin/admin-ui.fixtures";
import { makeCodingMockDeps } from "./admin-ui-coding.fixtures.ts";
import { codingAdminExtension } from "./coding-admin-extension.ts";

const ICON_FILENAMES = [
  "icon-192.png",
  "icon-512.png",
  "icon-maskable-192.png",
  "icon-maskable-512.png",
  "apple-touch-icon.png",
  "favicon-32.png",
];

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];

function makeApp() {
  const ctx = {
    env: {},
    prisma: {},
    services: {},
  } as unknown as AdminExtensionContext;
  const ui = codingAdminExtension.services?.(ctx)?.ui ?? {};
  return createAdminUIApp({ ...makeCodingMockDeps(), ...ui });
}

describe("admin app icon — PWA icon routes", () => {
  for (const filename of ICON_FILENAMES) {
    it(`GET /admin/icons/${filename} returns the Shipwright PNG`, async () => {
      const res = await makeApp().request(`/admin/icons/${filename}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("image/png");
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect([...bytes.slice(0, 4)]).toEqual(PNG_MAGIC);
      expect(bytes.length).toBeGreaterThan(500);
    });
  }
});

describe("admin app icon — page markup", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("authenticated page head links the favicon and the header shows the logo", async () => {
    const res = await makeApp().request(`/admin/agents/${AGENT_ID}`, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(
      '<link rel="icon" type="image/png" href="/admin/icons/favicon-32.png" />',
    );
    expect(html).toContain("/admin/icons/icon-192.png");
  });
});
