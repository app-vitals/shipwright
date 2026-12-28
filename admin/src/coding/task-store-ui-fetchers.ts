/**
 * admin/src/coding/task-store-ui-fetchers.ts
 *
 * The admin UI's view of the task-store fetchers. The UI resolves an optional
 * view-scope account id per request (none = the platform admin's all-accounts
 * view); this adapter is the one place that turns it into the `AccountScope`
 * the fetchers require, so nothing downstream can drop the scope by omission.
 */

import { scopeFromAccountId } from "./account-scope.ts";
import type { createTaskStoreFetchers } from "./task-store-fetchers.ts";

type Fetchers = ReturnType<typeof createTaskStoreFetchers>;

export function uiTaskStoreFetchers(f: Fetchers) {
  const s = scopeFromAccountId;
  return {
    fetchTaskStoreTasks: <T>(params: URLSearchParams, accountId?: string) =>
      f.fetchTaskStoreTasks<T>(params, s(accountId)),
    fetchTaskStoreTask: <T>(
      id: string,
      accountId?: string,
      readScope?: { agentIds: string[]; repos: string[] },
    ) => f.fetchTaskStoreTask<T>(id, s(accountId), readScope),
    releaseTask: (id: string, accountId?: string) =>
      f.releaseTask(id, s(accountId)),
    createTask: (body: Record<string, unknown>, accountId?: string) =>
      f.createTask(body, s(accountId)),
    patchTask: (
      id: string,
      patch: Record<string, unknown>,
      accountId?: string,
    ) => f.patchTask(id, patch, s(accountId)),
    fetchDistinctTaskValues: (accountId?: string) =>
      f.fetchDistinctTaskValues(s(accountId)),
    fetchTaskStorePrs: <T>(params: URLSearchParams, accountId?: string) =>
      f.fetchTaskStorePrs<T>(params, s(accountId)),
    fetchTaskStorePrById: <T>(
      id: string,
      accountId?: string,
      repos?: string[],
    ) => f.fetchTaskStorePrById<T>(id, s(accountId), repos),
    fetchVerificationChecks: <T>(params: URLSearchParams, accountId?: string) =>
      f.fetchVerificationChecks<T>(params, s(accountId)),
    fetchTaskStoreSessions: <T>(params: URLSearchParams, accountId?: string) =>
      f.fetchTaskStoreSessions<T>(params, s(accountId)),
    fetchTaskStoreSession: <T>(slug: string, accountId?: string) =>
      f.fetchTaskStoreSession<T>(slug, s(accountId)),
    patchTaskStoreSession: (
      slug: string,
      patch: { owner?: string },
      accountId?: string,
    ) => f.patchTaskStoreSession(slug, patch, s(accountId)),
    fetchSystemCrons: <T>(accountId?: string) =>
      f.fetchSystemCrons<T>(s(accountId)),
    fetchSystemCronTriggers: <T>(
      id: string,
      limit: number,
      accountId?: string,
    ) => f.fetchSystemCronTriggers<T>(id, limit, s(accountId)),
    fetchLatestCronRunsByRepo: <T>(cronId: string, accountId?: string) =>
      f.fetchLatestCronRunsByRepo<T>(cronId, s(accountId)),
    fetchBlockedSystemCronTasks: <T>(accountId?: string) =>
      f.fetchBlockedSystemCronTasks<T>(s(accountId)),
    patchSystemCron: (
      id: string,
      patch: Record<string, unknown>,
      accountId?: string,
    ) => f.patchSystemCron(id, patch, s(accountId)),
    createSystemCron: (body: Record<string, unknown>, accountId?: string) =>
      f.createSystemCron(body, s(accountId)),
    deleteSystemCron: (id: string, accountId?: string) =>
      f.deleteSystemCron(id, s(accountId)),
    setSystemCronEnabled: (id: string, enabled: boolean, accountId?: string) =>
      f.setSystemCronEnabled(id, enabled, s(accountId)),
  };
}
