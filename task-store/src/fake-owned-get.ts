/**
 * task-store/src/fake-owned-get.ts
 * Test-fake helper: adapts a `find(id, principal) => task | null` lookup into
 * the `TaskServiceLike.get(principal, id)` contract (missing => NotFoundError,
 * then the access-policy 403 ownership rule), so route smoke tests that fake
 * the service keep exercising ownership through the same policy as the real
 * TaskService.
 *
 * Account scoping is the fake's own business (as it was before `get` took a
 * Principal): `find` receives the principal and may filter on
 * `principal.accountId`; this helper only applies the ownership rules.
 */
import {
  type AccessibleTask,
  assertCanAccessTask,
  type Principal,
} from "./access-policy.ts";
import { NotFoundError } from "./errors.ts";

export function ownedGet<T extends object>(
  find: (id: string, principal: Principal) => Promise<T | null> | T | null,
): (principal: Principal, id: string) => Promise<T> {
  return async (principal, id) => {
    const task = await find(id, principal);
    if (!task) throw new NotFoundError("task not found");
    // Ownership only; fakes may omit accountId.
    assertCanAccessTask(
      { ...principal, accountId: null },
      task as unknown as AccessibleTask,
    );
    return task;
  };
}
