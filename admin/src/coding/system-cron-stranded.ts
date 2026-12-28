/**
 * admin/src/coding/system-cron-stranded.ts
 * Stranded system crons: crons enabled in the default account of a deployment
 * whose only account is a named one, so no agent can see the tasks they file.
 * `detectStranded` is the pure detection rule; `moveStranded` is the one-click
 * repair (enable in the target account, then disable in default; idempotent).
 */

import type { SystemCronItem } from "./admin-ui-system-crons.ts";

/**
 * KEPT copy of task-store's DEFAULT_ACCOUNT_ID (admin cannot import task-store: no dependency edge, extraction boundary;
 * task-store-constants-parity.unit.test.ts keeps them equal).
 */
export const DEFAULT_ACCOUNT_ID = "default";

export interface StrandedDetection {
  target: { id: string; name: string };
  crons: SystemCronItem[];
}

/**
 * Stranded when the deployment has exactly one account, it is not the default
 * account, and at least one cron is enabled in default. Null otherwise.
 */
export function detectStranded(
  accounts: readonly { id: string; name: string }[],
  defaultCrons: readonly SystemCronItem[],
): StrandedDetection | null {
  if (accounts.length !== 1) return null;
  const target = accounts[0] as { id: string; name: string };
  if (target.id === DEFAULT_ACCOUNT_ID) return null;
  const crons = defaultCrons.filter((c) => c.enabled);
  return crons.length > 0
    ? { target: { id: target.id, name: target.name }, crons }
    : null;
}

export interface MoveFetchers {
  fetchSystemCrons: (
    accountId: string,
  ) => Promise<{ systemCrons: SystemCronItem[] }>;
  patchSystemCron: (
    id: string,
    patch: {
      repoScope?: "all" | "selected";
      repos?: string[];
      maxOpenTasks?: number;
    },
    accountId: string,
  ) => Promise<unknown>;
  setSystemCronEnabled: (
    id: string,
    enabled: boolean,
    accountId: string,
  ) => Promise<unknown>;
  createSystemCron: (
    body: {
      id: string;
      name: string;
      schedule: string;
      timezone?: string;
      enabled?: boolean;
      titleTemplate: string;
      descriptionTemplate: string;
      repoScope?: "all" | "selected";
      repos?: string[];
      maxOpenTasks?: number;
    },
    accountId: string,
  ) => Promise<unknown>;
}

export interface MoveResult {
  moved: string[];
  skipped: string[];
  failed: string[];
}

/**
 * Moves each enabled default-account cron into `targetId`. Re-reads both
 * accounts first, so a second run finds nothing to do. A disabled target copy
 * is enabled in place (never re-created). The target is enabled
 * before default is disabled, so a failure never leaves a cron enabled
 * nowhere. Trigger history and filed tasks stay where they are.
 */
export async function moveStranded(
  targetId: string,
  f: MoveFetchers,
): Promise<MoveResult> {
  const result: MoveResult = { moved: [], skipped: [], failed: [] };
  const [def, tgt] = await Promise.all([
    f.fetchSystemCrons(DEFAULT_ACCOUNT_ID),
    f.fetchSystemCrons(targetId),
  ]);
  const held = new Map(tgt.systemCrons.map((c) => [c.id, c]));
  for (const cron of def.systemCrons.filter((c) => c.enabled)) {
    const existing = held.get(cron.id);
    const builtIn = cron.builtIn === true;
    if (existing?.enabled === true) {
      // Target already satisfies it (e.g. a prior run died before disabling
      // default): still disable in default so the banner clears on retry.
      try {
        await f.setSystemCronEnabled(cron.id, false, DEFAULT_ACCOUNT_ID);
        result.skipped.push(cron.id);
      } catch {
        result.failed.push(cron.id);
      }
      continue;
    }
    try {
      const repoScope = cron.repoScope ?? "all";
      const cap =
        cron.maxOpenTasks === undefined
          ? {}
          : { maxOpenTasks: cron.maxOpenTasks };
      if (builtIn) {
        await f.patchSystemCron(
          cron.id,
          {
            repoScope,
            ...(repoScope === "selected" ? { repos: cron.repos ?? [] } : {}),
            ...cap,
          },
          targetId,
        );
        await f.setSystemCronEnabled(cron.id, true, targetId);
      } else if (existing !== undefined) {
        // Disabled copy already held: enable it rather than re-create.
        await f.setSystemCronEnabled(cron.id, true, targetId);
      } else {
        await f.createSystemCron(
          {
            id: cron.id,
            name: cron.name,
            schedule: cron.schedule,
            timezone: cron.timezone,
            titleTemplate: cron.titleTemplate,
            descriptionTemplate: cron.descriptionTemplate,
            repoScope,
            ...(repoScope === "selected" ? { repos: cron.repos ?? [] } : {}),
            ...cap,
            enabled: true,
          },
          targetId,
        );
      }
      await f.setSystemCronEnabled(cron.id, false, DEFAULT_ACCOUNT_ID);
      result.moved.push(cron.id);
    } catch {
      result.failed.push(cron.id);
    }
  }
  return result;
}
