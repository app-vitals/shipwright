/**
 * task-store/src/fake-service-list.ts
 * Test-fake helper: GET /tasks orchestration (ready/blocked/paged branching,
 * owner resolution, status parsing) lives in TaskService.list. Route smoke
 * tests that fake the service wrap it with this so `list` runs the real
 * dispatch over the fake's own `list` (the paged read), `listReady`,
 * `listBlocked` and `resolveOwner`, and keep asserting on what the route
 * forwards to them.
 */
import { TaskService, type TaskServiceLike } from "./task-service.ts";

export function withServiceList<T extends Partial<TaskServiceLike>>(
  fake: T,
): T {
  const paged = fake.list;
  const dispatch = TaskService.prototype.list;
  return {
    ...fake,
    listPage: paged,
    // biome-ignore lint/suspicious/noExplicitAny: `this` is the (possibly re-spread) fake
    list(this: any, principal: unknown, filters: unknown) {
      return dispatch.call(this, principal as never, filters as never);
    },
  } as unknown as T;
}
