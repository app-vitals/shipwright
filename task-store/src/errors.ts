/**
 * task-store/src/errors.ts
 * Typed HTTP error classes for the task-store service.
 * Handlers throw these; the app's error handler maps them to HTTP responses.
 */

// ─── Base class ───────────────────────────────────────────────────────────────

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

// ─── HTTP error subclasses ────────────────────────────────────────────────────

export class NotFoundError extends ApiError {
  constructor(message = "Not found") {
    super(404, message);
    this.name = "NotFoundError";
  }
}

export class ConflictError extends ApiError {
  /** Optional structured fields merged into the JSON error body. */
  constructor(
    message = "Conflict",
    public readonly details?: Record<string, unknown>,
  ) {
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

export class UnprocessableEntityError extends ApiError {
  constructor(message = "Unprocessable entity") {
    super(422, message);
    this.name = "UnprocessableEntityError";
  }
}

export class UnauthorizedError extends ApiError {
  constructor(message = "Unauthorized") {
    super(401, message);
    this.name = "UnauthorizedError";
  }
}

export class ForbiddenError extends ApiError {
  constructor(message = "Forbidden") {
    super(403, message);
    this.name = "ForbiddenError";
  }
}

export class PayloadTooLargeError extends ApiError {
  constructor(message = "Payload too large") {
    super(413, message);
    this.name = "PayloadTooLargeError";
  }
}

export class WebhookDeliveryError extends ApiError {
  constructor(message = "Webhook delivery failed") {
    super(502, message);
    this.name = "WebhookDeliveryError";
  }
}

/** Why an admin-created write needs the caller to choose an account. */
export type AccountChoiceReason =
  | "multiple_accounts"
  | "no_account"
  | "no_repos"
  | "lookup_failed"
  | "session_in_several_accounts"
  | "account_required";

/**
 * multi-account-3.2: an admin-token write (or session lookup) could not pick
 * an account on its own. 422 when the answer is unclear, 503 when the account
 * lookup failed. Never falls back to the default account: the caller retries
 * with `?accountId=` chosen from `details.accountIds`.
 * account-consistency-7.1: `account_required` is the 422 for an admin-token
 * write that names no account and has no way to resolve one.
 */
export class AccountChoiceRequiredError extends ApiError {
  constructor(
    statusCode: 422 | 503,
    message: string,
    public readonly details: {
      reason: AccountChoiceReason;
      accountIds: string[];
      repos?: { repo: string; accountIds: string[] }[];
    },
  ) {
    super(statusCode, message);
    this.name = "AccountChoiceRequiredError";
  }
}
