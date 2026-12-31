/**
 * task-store/src/routes/whoami.ts
 * GET /whoami — what the calling token is: its own readOnly and agentId.
 * Any authenticated token may call it. Auth is applied by the parent app.
 */

import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { principalFromContext } from "../account-scope.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import { ErrorSchema } from "../openapi-schemas.ts";
import { callerIdentity } from "../token-service.ts";

const CallerIdentitySchema = z
  .object({
    readOnly: z.boolean().openapi({ example: true }),
    agentId: z.string().nullable().openapi({
      example: null,
      description: "null = admin token",
    }),
  })
  .openapi("CallerIdentity");

const whoamiRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["identity"],
  summary: "Describe the calling token",
  description:
    "Returns the caller's own `readOnly` flag and `agentId`, and nothing about any other token. Any valid token, read-only ones included, may call it.",
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: "The calling token",
      content: { "application/json": { schema: CallerIdentitySchema } },
    },
    401: {
      description: "Missing or invalid token",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

export function createWhoamiRoutes(): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();
  app.openapi(whoamiRoute, (c) =>
    c.json(callerIdentity(principalFromContext(c), c.get("readOnly")), 200),
  );
  return app;
}
