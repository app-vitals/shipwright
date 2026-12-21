/**
 * task-store/src/prs.expand.smoke.test.ts
 *
 * HTTP-contract smoke tests for GET /prs/:id?expand= (parsing, 400 on an
 * unknown value, forwarding to the service, the unchanged base response).
 * In-process via app.request().
 */

import { describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "./app.ts";
import type {
  GetPullRequestOptions,
  PullRequestServiceLike,
} from "./pull-request-service.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const ADMIN = { Authorization: "Bearer admin-token" };

const tokenService: TokenServiceLike = {
  async create() {
    throw new Error("not implemented");
  },
  async validate(raw: string) {
    return raw === "admin-token" ? { id: "tok-1", agentId: null } : null;
  },
  async revoke() {
    return null;
  },
  async list() {
    return [];
  },
  async update() {
    return null;
  },
};

const ROW = {
  id: "p1",
  repo: "org/r",
  prNumber: 7,
  state: "open",
  reviewState: "pending",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  findings: [],
  events: [],
};

function makeApp(captured: Array<GetPullRequestOptions | undefined> = []) {
  const prService = {
    async get(_p: unknown, _id: string, opts?: GetPullRequestOptions) {
      captured.push(opts);
      return {
        ...ROW,
        ...(opts?.expand?.length
          ? { expanded: { ci: [], expandedWith: opts.expand } }
          : {}),
      };
    },
  } as unknown as PullRequestServiceLike;
  return createTaskStoreApp({
    taskService: {} as TaskServiceLike,
    tokenService,
    pullRequestService: prService,
    sessionService: {} as SessionServiceLike,
  });
}

describe("GET /prs/:id?expand= (smoke)", () => {
  it("forwards the parsed expand values to the service", async () => {
    const captured: Array<GetPullRequestOptions | undefined> = [];
    const res = await makeApp(captured).request(
      "/prs/p1?expand=task, ci,passes,events,ci",
      { headers: ADMIN },
    );
    expect(res.status).toBe(200);
    expect(captured[0]?.expand).toEqual(["task", "ci", "passes", "events"]);
    const body = (await res.json()) as { expanded?: unknown };
    expect(body.expanded).toBeDefined();
  });

  it("without expand (or an empty one) forwards none and adds no key", async () => {
    const captured: Array<GetPullRequestOptions | undefined> = [];
    const app = makeApp(captured);
    for (const qs of ["", "?expand="]) {
      const res = await app.request(`/prs/p1${qs}`, { headers: ADMIN });
      expect(res.status).toBe(200);
      expect("expanded" in ((await res.json()) as object)).toBe(false);
    }
    expect(captured.every((o) => !o?.expand?.length)).toBe(true);
  });

  it("an unknown expand value is a 400 naming the valid values", async () => {
    const res = await makeApp().request("/prs/p1?expand=task,nope", {
      headers: ADMIN,
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("nope");
    expect(body.error).toContain("passes");
  });
});
