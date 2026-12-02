/**
 * admin/src/platform-row-mocks.fixtures.ts
 * Row factories for the platform Prisma models the admin smoke tests mock.
 *
 * Prisma row types make every column a required key, even ones with a DB
 * default, so an inline row literal breaks typecheck whenever @app-vitals/agent-admin
 * adds a column. Each factory spreads the columns this repo cares about plus
 * caller overrides, then casts to the platform row type: new platform columns
 * don't force a lockstep change here, and the code under test still sees the
 * same fields and values.
 */

import type {
  AgentCronJob,
  AgentMember,
  AgentPlugin,
  AgentToken,
  AgentTool,
} from "@app-vitals/agent-admin/prisma/client/client.ts";

/** Overrides may name columns the pinned platform row type doesn't have yet. */
type RowOverrides<T> = Partial<T> & Record<string, unknown>;

export function agentCronJobRow(
  overrides: RowOverrides<AgentCronJob> = {},
): AgentCronJob {
  return {
    id: "c1",
    agentId: "a1",
    schedule: "",
    prompt: "",
    channel: null,
    user: null,
    silent: false,
    enabled: true,
    preCheck: null,
    name: null,
    system: false,
    parentCronId: null,
    lockdownDisabledAt: null,
    runRequestedAt: null,
    runRequestedBy: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as AgentCronJob;
}

export function agentToolRow(
  overrides: RowOverrides<AgentTool> = {},
): AgentTool {
  return {
    id: "t1",
    agentId: "a1",
    pattern: "Read",
    enabled: true,
    createdAt: new Date(),
    ...overrides,
  } as AgentTool;
}

export function agentTokenRow(
  overrides: RowOverrides<AgentToken> = {},
): AgentToken {
  // Built as a non-fresh object so it compiles whether or not the pinned
  // AgentToken declares `kind` yet (no excess-property error, no missing key).
  const row = {
    id: "tok1",
    agentId: "a1",
    token: "hash",
    label: null,
    kind: "runtime",
    createdAt: new Date(),
    revokedAt: null,
    ...overrides,
  };
  return row as AgentToken;
}

export function agentPluginRow(
  overrides: RowOverrides<AgentPlugin> = {},
): AgentPlugin {
  return {
    id: "p1",
    agentId: "a1",
    name: "plugin",
    version: null,
    enabled: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as AgentPlugin;
}

/**
 * AgentMember is keyed by memberId; the pinned platform build still carries a
 * required `email` column that a later build drops (ACM-5.1). `email` is
 * accepted as an override so one factory typechecks against both.
 */
export function agentMemberRow(
  overrides: RowOverrides<AgentMember> = {},
): AgentMember {
  return {
    id: "m1",
    agentId: "a1",
    email: "member@example.com",
    memberId: "member-1",
    createdAt: new Date(),
    ...overrides,
  } as AgentMember;
}

/**
 * `{ [column]: email }` while the platform schema still has that per-user
 * email key column on the model, `{}` once it is dropped (ACM-5.1). Spread
 * into a Prisma `data` literal so integration fixtures satisfy both builds.
 */
export function legacyEmailKey<K extends string>(
  delegate: { fields: object },
  column: K,
  email: string,
): Record<K, string> {
  // Typed as present so the pinned build's required column is satisfied; the
  // later build ignores it at the type level and never receives it at runtime.
  return (column in delegate.fields ? { [column]: email } : {}) as Record<
    K,
    string
  >;
}
