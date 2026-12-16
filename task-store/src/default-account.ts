/**
 * The account every pre-multi-tenancy task-store row belongs to. Never use
 * NULL for task-store accountId — the column is NOT NULL with no default
 * (account-consistency-7.3), so every insert must name its account.
 */
export const DEFAULT_ACCOUNT_ID = "default";
