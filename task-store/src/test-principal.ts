/**
 * task-store/src/test-principal.ts
 * Shared Principal for tests that call TaskService / service methods directly.
 * Unrestricted (admin/system) unless overridden, so a test that does not care
 * about scope behaves as it did before services took a Principal.
 */

import {
  type Principal,
  SYSTEM_PRINCIPAL,
  scopeTaskCreates,
} from "./access-policy.ts";
import type { Prisma } from "./index.ts";
import {
  stampCreateAccounts,
  type TaskCreateData,
  type TaskCreateOptions,
} from "./task-service.ts";

/** The unrestricted principal (admin token / internal caller). */
export const TEST_PRINCIPAL: Principal = SYSTEM_PRINCIPAL;

/** A principal with the given scope; unspecified fields stay unrestricted. */
export function testPrincipal(overrides: Partial<Principal> = {}): Principal {
  return { ...SYSTEM_PRINCIPAL, ...overrides };
}

/**
 * For fake TaskServices in route smoke tests: apply the same create-path
 * authorization the real TaskService applies (scopeTaskCreates), so a route
 * test still observes repo-scope 400s, the no-access 403 and account stamping.
 */
export function scopeOne<T>(principal: Principal, input: T): T {
  return scopeTaskCreates(principal, [input as { repo?: unknown }])[0] as T;
}

/** Bulk flavour of scopeOne. */
export function scopeAll<T>(principal: Principal, inputs: T[]): T[] {
  return scopeTaskCreates(principal, inputs as { repo?: unknown }[]) as T[];
}

/**
 * Async flavour for fakes that must mirror the real service's account
 * resolution (override / lookup) as well as scoping.
 */
export async function stampAndScopeAll<T>(
  principal: Principal,
  inputs: T[],
  options: TaskCreateOptions = {},
): Promise<T[]> {
  const stamped = await stampCreateAccounts(
    principal,
    inputs as TaskCreateData[],
    options,
  );
  return scopeTaskCreates(principal, stamped as { repo?: unknown }[]) as T[];
}
