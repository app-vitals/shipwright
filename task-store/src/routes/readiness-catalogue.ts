/**
 * task-store/src/routes/readiness-catalogue.ts
 * Readiness catalogue route (RDY-13.2).
 *
 * Returns an OpenAPIHono sub-app mounted at /readiness by app.ts. Auth is
 * applied by the parent app; any authenticated token reads the same content.
 *
 *   GET /readiness/catalogue   catalogue version, levels, checks, system-cron
 *                              summaries and per-owner per-level descriptions.
 *
 * Holds no text of its own: everything is read from the shared
 * readiness-catalogue.ts and system-cron-text.ts modules.
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import {
  CRON_JOINS_AT,
  READINESS_CATALOGUE,
  READINESS_CATALOGUE_VERSION,
  READINESS_LEVELS,
  READINESS_OWNERS,
  type ReadinessLevel,
} from "../../../plugins/shipwright/scripts/readiness-catalogue.ts";
import {
  SYSTEM_CRON_LEVEL_DOCS,
  systemCronDocs,
} from "../../../plugins/shipwright/scripts/system-cron-text.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import { ReadinessCatalogueResponseSchema } from "../openapi-schemas.ts";
import { DEFAULT_SYSTEM_CRONS } from "../system-cron-service.ts";

const LEVELS: readonly ReadinessLevel[] = [1, 2, 3, 4, 5];

const catalogueRoute = createRoute({
  method: "get",
  path: "/catalogue",
  tags: ["Readiness"],
  summary: "Agent-readiness catalogue",
  description:
    "The readiness catalogue: `version`, the five `levels` with their question, every `checks` entry (id, title, level, owner), `systemCrons` (summary and docs anchor for every seeded system cron) and `owners` (each owning cron's `joinsAt` level plus a description, docs anchor and `notYet` flag per level 1-5). Identical for every token and account.",
  responses: {
    200: {
      content: {
        "application/json": { schema: ReadinessCatalogueResponseSchema },
      },
      description: "Readiness catalogue",
    },
  },
});

function buildCatalogue() {
  return {
    version: READINESS_CATALOGUE_VERSION,
    levels: LEVELS.map((level) => ({
      level,
      question: READINESS_LEVELS[level],
    })),
    checks: READINESS_CATALOGUE.map(({ id, title, level, owner }) => ({
      id,
      title,
      level,
      owner,
    })),
    systemCrons: DEFAULT_SYSTEM_CRONS.flatMap(({ id }) => {
      const doc = systemCronDocs(id);
      return doc
        ? [{ id, summary: doc.summary, docsAnchor: doc.docsAnchor }]
        : [];
    }),
    owners: READINESS_OWNERS.map((id) => ({
      id,
      joinsAt: CRON_JOINS_AT[id],
      levels: LEVELS.map((level) => ({
        level,
        ...SYSTEM_CRON_LEVEL_DOCS[id][level],
      })),
    })),
  };
}

export function createReadinessCatalogueRoutes(): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();
  app.openapi(catalogueRoute, (c) => c.json(buildCatalogue(), 200));
  return app;
}
