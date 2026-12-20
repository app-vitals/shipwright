import { describe, expect, it } from "bun:test";
import {
  assertAdmin,
  assertCanAccessTask,
  assertRepoInScope,
  canAccessTask,
  principalFromAuth,
  SYSTEM_PRINCIPAL,
} from "./access-policy.ts";
import { NO_ACCESS_ACCOUNT_ID } from "./auth.ts";
import { BadRequestError, ForbiddenError } from "./errors.ts";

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
    expect(canAccessTask(principalFromAuth({ agentId: null, repos: null, accountId: null }), task())).toBe(true);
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
    expect(canAccessTask(agent, task({ repo: "org/in", accountId: "x" }))).toBe(false);
  });
  it("no-access account matches nothing", () => {
    const p = principalFromAuth({ agentId: "a1", repos: ["org/in"], accountId: NO_ACCESS_ACCOUNT_ID });
    expect(canAccessTask(p, task({ repo: "org/in", assignee: "a1" }))).toBe(false);
  });
  it("assertCanAccessTask throws 403", () => {
    expect(() => assertCanAccessTask(agent, task())).toThrow(ForbiddenError);
    expect(() => assertCanAccessTask(agent, task({ assignee: "a1" }))).not.toThrow();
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
