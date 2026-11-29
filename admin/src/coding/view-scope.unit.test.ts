import { describe, expect, it } from "bun:test";
import type { CallerScope } from "@app-vitals/agent-admin/caller-scope";
import {
  resolveRoleViewScope,
  roleViewScope,
  viewScopeQuery,
  withRepos,
} from "./view-scope.ts";

const scoped = (over: Partial<Extract<CallerScope, { kind: "scoped" }>>) =>
  ({ kind: "scoped", accountId: null, agentIds: [], ...over }) as CallerScope;

describe("roleViewScope", () => {
  it("maps an admin to all", () => {
    expect(roleViewScope({ kind: "all" }, null)).toEqual({ kind: "all" });
  });

  it("maps an owner to their account", () => {
    expect(
      roleViewScope(
        scoped({ accountId: "acc", agentIds: ["a"], role: "owner" }),
        ["o/r"],
      ),
    ).toEqual({ kind: "account", accountId: "acc", agentIds: ["a"] });
  });

  it("maps a role-less account user to the account (legacy)", () => {
    expect(roleViewScope(scoped({ accountId: "acc" }), []).kind).toBe(
      "account",
    );
  });

  it("maps a member (flag off) to their repos", () => {
    expect(roleViewScope(scoped({ agentIds: ["a"] }), ["o/r"])).toEqual({
      kind: "member",
      agentIds: ["a"],
      repos: ["o/r"],
    });
  });

  it("maps an account member to their repos, pinned to the account", () => {
    expect(
      roleViewScope(
        scoped({ accountId: "acc", agentIds: ["a"], role: "member" }),
        ["o/r"],
      ),
    ).toEqual({
      kind: "member",
      agentIds: ["a"],
      repos: ["o/r"],
      accountId: "acc",
    });
  });

  it("maps a member with no agents to none", () => {
    expect(roleViewScope(scoped({}), [])).toEqual({ kind: "none" });
  });

  it("keeps a member with agents but no repos as an empty repo set", () => {
    const v = roleViewScope(scoped({ agentIds: ["a"] }), []);
    expect(v).toMatchObject({ kind: "member", repos: [] });
  });
});

describe("viewScopeQuery", () => {
  it("is unrestricted for all", () => {
    expect(viewScopeQuery({ kind: "all" })).toEqual({});
  });
  it("sends accountId for an owner", () => {
    expect(
      viewScopeQuery({ kind: "account", accountId: "acc", agentIds: [] }),
    ).toEqual({ accountId: "acc" });
  });
  it("sends repos for a member, even when empty", () => {
    expect(
      viewScopeQuery({ kind: "member", agentIds: ["a"], repos: [] }),
    ).toEqual({ repos: [] });
    expect(
      viewScopeQuery({
        kind: "member",
        agentIds: ["a"],
        repos: ["o/r"],
        accountId: "acc",
      }),
    ).toEqual({ repos: ["o/r"], accountId: "acc" });
  });
});

describe("withRepos", () => {
  it("sets a csv repos param without mutating the input", () => {
    const p = new URLSearchParams({ state: "all" });
    expect(withRepos(p, ["o/a", "o/b"]).get("repos")).toBe("o/a,o/b");
    expect(p.has("repos")).toBe(false);
  });
  it("sends an empty value for an empty set", () => {
    expect(withRepos(new URLSearchParams(), []).toString()).toBe("repos=");
  });
});

describe("resolveRoleViewScope", () => {
  const member = async () => scoped({ agentIds: ["a"] });

  it("short-circuits an admin", async () => {
    const v = await resolveRoleViewScope(true, "x@y.z", {
      callerScopeResolver: async () => {
        throw new Error("unused");
      },
      listAgentRepos: async () => [],
    });
    expect(v).toEqual({ kind: "all" });
  });

  it("resolves a member's repos from their agents", async () => {
    const v = await resolveRoleViewScope(false, "m@y.z", {
      callerScopeResolver: member,
      listAgentRepos: async () => [["o/a"], ["o/a", "o/b"]],
    });
    expect(v).toMatchObject({ kind: "member", repos: ["o/a", "o/b"] });
  });

  it("fails closed to an empty repo set when the repo lookup errors", async () => {
    const v = await resolveRoleViewScope(false, "m@y.z", {
      callerScopeResolver: member,
      listAgentRepos: async () => {
        throw new Error("db down");
      },
    });
    expect(v).toMatchObject({ kind: "member", repos: [] });
  });

  it("fails closed to none when the caller-scope resolver errors", async () => {
    const v = await resolveRoleViewScope(false, "m@y.z", {
      callerScopeResolver: async () => {
        throw new Error("boom");
      },
      listAgentRepos: async () => [["o/a"]],
    });
    expect(v).toEqual({ kind: "none" });
  });
});
