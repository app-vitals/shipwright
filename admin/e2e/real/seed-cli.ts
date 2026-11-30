/**
 * admin/e2e/real/seed-cli.ts
 *
 * Bun entrypoint that seeds the real-services databases (see seed.ts). Run by
 * the harness; also usable by hand:
 *   bun run admin/e2e/real/seed-cli.ts
 */

import { databaseUrls } from "./config.ts";
import { seedAll } from "./seed.ts";

await seedAll(databaseUrls());
console.log("[e2e-real] seeded");
