/**
 * metrics/src/lib/errors.ts
 * Typed HTTP error classes for use across all service handlers.
 */

import { callerLabel } from "@app-vitals/agent-lib/request-context";
import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AuthEnv } from "./api-auth.ts";

export class ApiError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }

  /**
   * Alias for `statusCode` so `@sentry/hono`'s `defaultShouldHandleError`
   * (which reads `error.status`, not `error.statusCode`) correctly recognizes
   * already-handled 3xx/4xx responses and skips its own independent capture.
   */
  get status(): number {
    return this.statusCode;
  }
}

export class NotFoundError extends ApiError {
  constructor(message = "Not found") {
    super(404, message);
    this.name = "NotFoundError";
  }
}

export class ConflictError extends ApiError {
  constructor(message = "Conflict") {
    super(409, message);
    this.name = "ConflictError";
  }
}

export class BadRequestError extends ApiError {
  constructor(message = "Bad request") {
    super(400, message);
    this.name = "BadRequestError";
  }
}

export class ForbiddenError extends ApiError {
  constructor(message = "Forbidden") {
    super(403, message);
    this.name = "ForbiddenError";
  }
}

export class UnprocessableEntityError extends ApiError {
  constructor(message = "Unprocessable entity") {
    super(422, message);
    this.name = "UnprocessableEntityError";
  }
}

export class BadGatewayError extends ApiError {
  constructor(message = "Bad gateway") {
    super(502, message);
    this.name = "BadGatewayError";
  }
}

/**
 * Shared onError factory for all metrics Hono apps. `sentryClient` is optional
 * and undefined means Sentry is not initialized (SENTRY_DSN unset) — the
 * capture calls are simply skipped. Production wiring in server.ts passes the
 * real `Sentry` from `@sentry/bun` only when SENTRY_DSN is set.
 */
export function makeOnError(
  servicePrefix: string,
  sentryClient?: ErrorCapturingClient,
) {
  return (err: Error, c: Context<AuthEnv>) => {
    if (err.message.includes("Malformed JSON")) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    // zod-openapi 1.x: 415 for a non-JSON Content-Type on a JSON-body route.
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: err.message }, err.status as 400 | 415);
    }
    if (err instanceof ApiError) {
      if (err.statusCode >= 500) {
        console.error("[%s] error:", servicePrefix, err);
        sentryClient?.captureException(err);
      }
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 401 | 403 | 404 | 409 | 422 | 500 | 502,
      );
    }
    console.error(
      "[%s] unhandled error (caller: %s):",
      servicePrefix,
      callerLabel(c.get("caller")),
      err,
    );
    sentryClient?.captureException(err);
    return c.json({ error: err.message }, 500);
  };
}
