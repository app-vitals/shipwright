import { describe, expect, it } from "bun:test";
import type { AccessibleTask } from "./access-policy.ts";
import {
  agentScopeFromPrincipal,
  assertAdmin,
  assertCanAccessTask,
  assertCanUpdateTaskFields,
  assertRepoInScope,
  canAccessTask,
  partitionReposByScope,
  principalActor,
  principalFromAuth,
  reposOutsideScope,
  SYSTEM_PRINCIPAL,
} from "./access-policy.ts";
import { NO_ACCESS_ACCOUNT_ID } from "./auth.ts";
import { BadRequestError, ForbiddenError, NotFoundError } from "./errors.ts";

const agent = principalFromAuth({
  agentId: "a1",
  repos: ["org/in"],
  accountId: "acc",
});
const task = (o: object = {}) => ({
  accountId: "acc",
  assignee: null,
  claimedBy: null,
  repo: "org/other",
  ...o,
});

describe("canAccessTask", () => {
  it("admin/system is unrestricted", () => {
    expect(canAccessTask(SYSTEM_PRINCIPAL, task())).toBe(true);
    expect(
      canAccessTask(
        principalFromAuth({ agentId: null, repos: null, accountId: null }),
        task(),
      ),
    ).toBe(true);
  });
  it("allows assignee", () => {
    expect(canAccessTask(agent, task({ assignee: "a1" }))).toBe(true);
  });
  it("allows claimedBy", () => {
    expect(canAccessTask(agent, task({ claimedBy: "a1" }))).toBe(true);
  });
  it("allows in-repo-scope", () => {
    expect(canAccessTask(agent, task({ repo: "org/in" }))).toBe(true);
  });
  it("denies out-of-scope, other owner, null repo", () => {
    expect(canAccessTask(agent, task({ assignee: "b" }))).toBe(false);
    expect(canAccessTask(agent, task({ repo: null }))).toBe(false);
  });
  it("denies a task in another account", () => {
    expect(canAccessTask(agent, task({ repo: "org/in", accountId: "x" }))).toBe(
      false,
    );
  });
  it("no-access account matches nothing", () => {
    const p = principalFromAuth({
      agentId: "a1",
      repos: ["org/in"],
      accountId: NO_ACCESS_ACCOUNT_ID,
    });
    expect(canAccessTask(p, task({ repo: "org/in", assignee: "a1" }))).toBe(
      false,
    );
  });
  it("denies an account-scoped principal when task.accountId is missing", () => {
    const noAccount = {
      assignee: "a1",
      claimedBy: null,
      repo: "org/in",
    } as unknown as AccessibleTask;
    expect(canAccessTask(agent, noAccount)).toBe(false);
    expect(() => assertCanAccessTask(agent, noAccount)).toThrow(NotFoundError);
    expect(canAccessTask(SYSTEM_PRINCIPAL, noAccount)).toBe(true);
  });
  it("assertCanAccessTask throws 403 for an in-account task the agent does not own", () => {
    expect(() => assertCanAccessTask(agent, task())).toThrow(ForbiddenError);
    expect(() =>
      assertCanAccessTask(agent, task({ assignee: "a1" })),
    ).not.toThrow();
  });
  it("assertCanAccessTask throws 404 (not 403) for a task in another account", () => {
    const other = task({ repo: "org/in", accountId: "x" });
    expect(() => assertCanAccessTask(agent, other)).toThrow(NotFoundError);
    expect(() => assertCanAccessTask(agent, other)).not.toThrow(ForbiddenError);
  });
  it("assertCanAccessTask throws 404 (not 403) for the NO_ACCESS principal", () => {
    const p = principalFromAuth({
      agentId: "a1",
      repos: ["org/in"],
      accountId: NO_ACCESS_ACCOUNT_ID,
    });
    const owned = task({ repo: "org/in", assignee: "a1" });
    expect(() => assertCanAccessTask(p, owned)).toThrow(NotFoundError);
    expect(() => assertCanAccessTask(p, owned)).not.toThrow(ForbiddenError);
  });
});

describe("assertRepoInScope", () => {
  it("passes for admin, in-scope, and absent repo", () => {
    expect(() => assertRepoInScope(SYSTEM_PRINCIPAL, "org/x")).not.toThrow();
    expect(() => assertRepoInScope(agent, "org/in")).not.toThrow();
    expect(() => assertRepoInScope(agent, null)).not.toThrow();
    expect(() => assertRepoInScope(agent, undefined)).not.toThrow();
  });
  it("throws 400 out of scope", () => {
    expect(() => assertRepoInScope(agent, "org/x")).toThrow(BadRequestError);
  });
});

describe("assertCanUpdateTaskFields", () => {
  it("refuses an agent principal each claim-lifecycle field", () => {
    for (const key of ["claimedBy", "claimedAt", "heartbeatAt"]) {
      expect(() => assertCanUpdateTaskFields(agent, { [key]: null })).toThrow(
        `agent tokens cannot set '${key}' via PATCH — use /claim or /release`,
      );
    }
  });
  it("refuses an agent principal status 'pending'", () => {
    expect(() =>
      assertCanUpdateTaskFields(agent, { status: "pending" }),
    ).toThrow(BadRequestError);
  });
  it("refuses an agent principal an out-of-scope repo", () => {
    expect(() => assertCanUpdateTaskFields(agent, { repo: "org/x" })).toThrow(
      "repo 'org/x' is not in this agent's scope",
    );
  });
  it("allows ordinary agent writes and any write by the system principal", () => {
    expect(() =>
      assertCanUpdateTaskFields(agent, {
        title: "x",
        status: "in_progress",
        repo: "org/in",
      }),
    ).not.toThrow();
    expect(() =>
      assertCanUpdateTaskFields(SYSTEM_PRINCIPAL, {
        claimedBy: "a2",
        claimedAt: new Date(),
        heartbeatAt: new Date(),
        status: "pending",
        repo: "org/x",
      }),
    ).not.toThrow();
  });
});

describe("assertAdmin", () => {
  it("allows admin, rejects agent with the message", () => {
    expect(() => assertAdmin(SYSTEM_PRINCIPAL, "m")).not.toThrow();
    expect(() => assertAdmin(agent, "admin only")).toThrow("admin only");
  });
});

describe("principalFromAuth", () => {
  it("fails closed on missing agent scope", () => {
    const p = principalFromAuth({ agentId: "a", repos: null, accountId: null });
    expect(p.repos).toEqual([]);
    expect(p.accountId).toBe(NO_ACCESS_ACCOUNT_ID);
  });
});

describe("agentScopeFromPrincipal", () => {
  it("is undefined for system, scoped for an agent (empty scope stays scoped)", () => {
    expect(agentScopeFromPrincipal(SYSTEM_PRINCIPAL)).toBeUndefined();
    expect(agentScopeFromPrincipal(agent)).toEqual({
      agentId: "a1",
      repos: ["org/in"],
    });
    const empty = principalFromAuth({
      agentId: "a2",
      repos: null,
      accountId: "acc",
    });
    expect(agentScopeFromPrincipal(empty)).toEqual({
      agentId: "a2",
      repos: [],
    });
  });
});

describe("reposOutsideScope / partitionReposByScope", () => {
  it("system covers everything", () => {
    expect(reposOutsideScope(SYSTEM_PRINCIPAL, ["org/x"])).toEqual([]);
    expect(partitionReposByScope(SYSTEM_PRINCIPAL, ["org/x"])).toEqual({
      covered: ["org/x"],
      uncovered: [],
    });
  });
  it("agent: keeps request order, collapses duplicates", () => {
    expect(
      reposOutsideScope(agent, ["org/z", "org/in", "org/z", "org/y"]),
    ).toEqual(["org/z", "org/y"]);
    expect(partitionReposByScope(agent, ["org/z", "org/in", "org/z"])).toEqual({
      covered: ["org/in"],
      uncovered: ["org/z"],
    });
  });
  it("an empty-scope agent covers nothing", () => {
    const empty = principalFromAuth({
      agentId: "a2",
      repos: null,
      accountId: "acc",
    });
    expect(partitionReposByScope(empty, ["org/in"]).uncovered).toEqual([
      "org/in",
    ]);
  });
});

describe("principalActor", () => {
  it("is the agent id, else admin", () => {
    expect(principalActor(agent)).toBe("a1");
    expect(principalActor(SYSTEM_PRINCIPAL)).toBe("admin");
  });
});
