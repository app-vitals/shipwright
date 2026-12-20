/**
 * task-store/src/routes/tokens.ts
 * Token management routes — admin tokens only.
 *
 * Returns an OpenAPIHono sub-app mounted at /tokens by app.ts. Auth is applied
 * by the parent app. All routes here require an admin token (agentId === null).
 *
 * Routes:
 *   GET    /tokens       list (hash + metadata, never raw values)
 *   POST   /tokens       create — returns the raw token once
 *   PATCH  /tokens/:id   update label and/or agentId
 *   DELETE /tokens/:id   revoke
 */

import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { principalFromAuth } from "../access-policy.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import { BadRequestError, NotFoundError } from "../errors.ts";
import { ErrorSchema, TaskTokenSchema } from "../openapi-schemas.ts";
import { assertTokenAdmin, type TokenServiceLike } from "../token-service.ts";

// ─── Extra schemas for token routes ───────────────────────────────────────────

const TaskTokenWithRawSchema = TaskTokenSchema.extend({
  rawToken: z.string().openapi({ example: "raw-token-value-shown-once" }),
}).openapi("TaskTokenWithRaw");

const TokenBodySchema = z
  .object({
    label: z.string().optional().openapi({ example: "ci-runner" }),
    agentId: z.string().optional().openapi({ example: "agent-id-123" }),
    readOnly: z.boolean().optional().openapi({
      example: false,
      description:
        "Mint a read-only token: GET/HEAD/OPTIONS only, every write returns 403. Defaults to false (writable).",
    }),
  })
  .openapi("TokenBody");

const TokenIdParamSchema = z.object({
  id: z.string().openapi({ example: "clxtoken123456" }),
});

// ─── Route definitions ────────────────────────────────────────────────────────

const listTokensRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["tokens"],
  summary: "List all tokens",
  description:
    "Admin-only. Returns token metadata (hash, label, agentId) for every token — raw token values are never returned once past creation.",
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: "Array of token metadata",
      content: { "application/json": { schema: z.array(TaskTokenSchema) } },
    },
    403: {
      description: "Forbidden — admin token required",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const createTokenRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["tokens"],
  summary: "Create a new token — raw value returned exactly once",
  description:
    "Admin-only. Body is optional: `{ label?, agentId?, readOnly? }`. `readOnly: true` mints a token that can only call GET routes (every POST/PATCH/DELETE returns `403`); it defaults to `false`. Omitting `agentId` creates an unrestricted admin token; supplying it creates an agent-scoped token. Only the token's SHA-256 hash is persisted — the raw value is included in this response and never retrievable again.",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      required: false,
      content: { "application/json": { schema: TokenBodySchema } },
    },
  },
  responses: {
    201: {
      description: "Created token including the one-time raw value",
      content: { "application/json": { schema: TaskTokenWithRawSchema } },
    },
    403: {
      description: "Forbidden — admin token required",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const updateTokenRoute = createRoute({
  method: "patch",
  path: "/:id",
  tags: ["tokens"],
  summary: "Update token label and/or agentId",
  description:
    "Admin-only. Body: `{ label?, agentId? }`. Returns `400` if the target token has already been revoked.",
  security: [{ bearerAuth: [] }],
  request: {
    params: TokenIdParamSchema,
    body: {
      required: false,
      content: { "application/json": { schema: TokenBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Updated token metadata",
      content: { "application/json": { schema: TaskTokenSchema } },
    },
    400: {
      description: "Bad request — token is revoked",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden — admin token required",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Token not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const revokeTokenRoute = createRoute({
  method: "delete",
  path: "/:id",
  tags: ["tokens"],
  summary: "Revoke a token",
  description:
    "Admin-only. Soft-deletes the token by setting `revokedAt` — the record is not removed, so its history stays intact, but the raw token stops authenticating requests.",
  security: [{ bearerAuth: [] }],
  request: {
    params: TokenIdParamSchema,
  },
  responses: {
    200: {
      description: "Revoked token metadata",
      content: { "application/json": { schema: TaskTokenSchema } },
    },
    403: {
      description: "Forbidden — admin token required",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Token not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createTokensRoutes(
  tokenService: TokenServiceLike,
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  // Token management is admin-only; TokenService enforces it per operation
  // and the middleware below repeats it ahead of body validation.
  const principalOf = (c: Context<TaskStoreAuthEnv>) =>
    principalFromAuth({
      agentId: c.get("agentId"),
      repos: c.get("repos"),
      accountId: c.get("accountId"),
    });

  // Gate before zod-openapi body validation so an agent gets 403, not 400.
  app.use("*", async (c, next) => {
    assertTokenAdmin(principalOf(c));
    return next();
  });

  // ─── List ──────────────────────────────────────────────────────────────────
  app.openapi(listTokensRoute, async (c) => {
    const tokens = await tokenService.list(principalOf(c));
    return c.json(tokens, 200);
  });

  // ─── Create ────────────────────────────────────────────────────────────────
  app.openapi(createTokenRoute, async (c) => {
    let label: string | undefined;
    let agentId: string | undefined;
    let readOnly: boolean | undefined;
    try {
      const body = (await c.req.json()) as {
        label?: unknown;
        agentId?: unknown;
        readOnly?: unknown;
      };
      if (typeof body.label === "string") label = body.label;
      if (typeof body.agentId === "string") agentId = body.agentId;
      if (typeof body.readOnly === "boolean") readOnly = body.readOnly;
      // Note: `repos` field is intentionally not validated here — repo-scoped
      // tokens are not yet persisted (no TaskToken.repos column). The field is
      // silently ignored until persistence is implemented.
    } catch (_err) {
      // No body / invalid JSON → create an unlabeled admin token.
    }
    const { token, rawToken } = await tokenService.create(
      principalOf(c),
      label,
      agentId,
      readOnly,
    );
    // The raw token is returned exactly once, here.
    return c.json({ ...token, rawToken }, 201);
  });

  // ─── Update ────────────────────────────────────────────────────────────────
  app.openapi(updateTokenRoute, async (c) => {
    let label: string | undefined;
    let agentId: string | undefined;
    try {
      const body = (await c.req.json()) as {
        label?: unknown;
        agentId?: unknown;
      };
      if (typeof body.label === "string") label = body.label;
      if (typeof body.agentId === "string") agentId = body.agentId;
    } catch (_err) {
      // Invalid JSON — proceed with undefined fields
    }

    const tokenId = c.req.param("id");
    try {
      const updated = await tokenService.update(principalOf(c), tokenId, {
        label,
        agentId,
      });
      if (!updated) throw new NotFoundError("token not found");
      return c.json(updated, 200);
    } catch (err: unknown) {
      // Check if it's a "revoked token" error
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code: string }).code === "REVOKED"
      ) {
        throw new BadRequestError("token is revoked");
      }
      throw err;
    }
  });

  // ─── Revoke ────────────────────────────────────────────────────────────────
  app.openapi(revokeTokenRoute, async (c) => {
    const revoked = await tokenService.revoke(
      principalOf(c),
      c.req.param("id"),
    );
    if (!revoked) throw new NotFoundError("token not found");
    return c.json(revoked, 200);
  });

  return app;
}
