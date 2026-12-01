/**
 * admin/e2e/real/global-setup.ts
 *
 * Playwright globalSetup for the real-services project: seeds the databases,
 * boots the real task store and admin, and returns the teardown that stops
 * them. Self-serve comes from E2E_REAL_SELF_SERVE ("enabled" or off).
 */

import { databaseUrls, selfServeFromEnv } from "./config.ts";
import { startRealStack } from "./harness.ts";

export default async function globalSetup(): Promise<() => Promise<void>> {
  const urls = databaseUrls();
  const stack = await startRealStack({
    adminDatabaseUrl: urls.admin,
    taskStoreDatabaseUrl: urls.taskStore,
    selfServe: selfServeFromEnv(),
    seed: true,
  });
  return async () => {
    stack.stop();
  };
}
