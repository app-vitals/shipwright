/**
 * Playwright configuration for the real-services admin specs (e2e/real/).
 * Separate from playwright.config.ts, which keeps running the fake-data specs
 * unchanged. globalSetup seeds Postgres and boots the real admin and task
 * store; set E2E_REAL_SELF_SERVE=enabled to run with self-serve on.
 */

import { defineConfig } from "@playwright/test";
import { ADMIN_URL } from "./e2e/real/config.ts";

export default defineConfig({
  testDir: "./e2e/real",
  testMatch: "**/*.e2e.ts",
  globalSetup: "./e2e/real/global-setup.ts",
  timeout: 30_000,
  retries: 1,
  // One shared seeded stack, so specs must not run against it concurrently
  // in ways that mutate it.
  workers: 1,
  use: {
    baseURL: ADMIN_URL,
    headless: true,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium-real", use: { browserName: "chromium" } }],
});
