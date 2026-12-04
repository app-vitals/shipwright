/**
 * Playwright configuration for Metrics Dashboard E2E tests.
 * Runs headless Chromium against a local Bun.serve instance.
 */

import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.e2e.ts",
  timeout: 30_000,
  retries: 1,
  use: {
    baseURL: "http://localhost:3461",
    headless: true,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      testIgnore: "**/page-load-budget.e2e.ts",
      use: { browserName: "chromium" },
    },
    // Load-time budgets are wall-clock assertions, so this project runs alone,
    // after the functional project has finished: CPU contention from sibling
    // workers would otherwise eat into the ceilings. It boots its own server
    // on separate ports (3471-3473).
    {
      name: "page-load-budget",
      testMatch: "**/page-load-budget.e2e.ts",
      dependencies: ["chromium"],
      use: { browserName: "chromium" },
    },
  ],
});
