/**
 * tools/identity-tools.ts
 * `whoami` and `accounts_list`: who the caller is, which accounts they may see,
 * and which optional data this deployment can answer questions about.
 */

import { z } from "zod";
import pkg from "../../package.json" with { type: "json" };
import { buildEnvelope } from "../envelope.ts";
import { UpstreamError } from "../upstream/upstream-reader.ts";
import {
  type Account,
  listAccounts,
  rejectUnsupported,
} from "./common-inputs.ts";
import {
  defineTool,
  type Identity,
  isMember,
  type ToolContext,
} from "./tool-module.ts";

/**
 * The caller's identity layers onto ToolContext (http-transport.ts). An OAuth
 * user is a platform admin, or (with member sign-in on) an account owner or
 * member limited to chat; a context with no identity is the service.
 */
const SERVICE_IDENTITY_NOTE =
  "email is null because the caller is the service credential, not a signed-in user.";
const ACCOUNTS_NOTE =
  "accounts lists every account this server's service credential can read; it is not filtered to the calling user.";

const MEMBER_NOTE =
  "This connection is limited to chat: you signed in as an account owner or member, not a platform admin. The read tools are not available to it, so accounts and optionalData are not reported. Use the chat tools to talk to your agents.";

/**
 * whoami for an account owner or member: built from the identity alone, with
 * no upstream call, since every reader holds the server's own credential.
 */
export function memberWhoami(
  args: Record<string, unknown>,
  identity: Extract<Identity, { kind: "user" }>,
  now: () => Date,
) {
  rejectUnsupported("whoami", args, []);
  return buildEnvelope({
    data: {
      email: identity.email,
      isAdmin: false,
      accounts: null,
      serverVersion: pkg.version,
      optionalData: { qualityMetrics: null, oneShotEvidence: null },
    },
    asOf: now().toISOString(),
    notes: [MEMBER_NOTE],
  });
}

/** true on 2xx, false on 404 (feature off), null (unknown) on anything else. */
async function probe(
  run: () => Promise<unknown>,
  note: string,
  notes: string[],
): Promise<boolean | null> {
  try {
    await run();
    return true;
  } catch (err) {
    if (err instanceof UpstreamError && err.status === 404) return false;
    notes.push(note);
    return null;
  }
}

async function evidenceAvailable(
  ctx: ToolContext,
  notes: string[],
): Promise<boolean | null> {
  try {
    const body = (await ctx.taskStore.get("/prs", { limit: 1 })) as {
      prs?: Record<string, unknown>[];
    } | null;
    const row = body?.prs?.[0];
    if (!row) {
      notes.push(
        "oneShotEvidence is unknown: the task store returned no pull requests to inspect.",
      );
      return null;
    }
    return "verdictOutcome" in row;
  } catch {
    notes.push(
      "oneShotEvidence is unknown: the task store could not be queried.",
    );
    return null;
  }
}

export const whoamiTool = defineTool({
  name: "whoami",
  description:
    "Say who you are signed in as (email, admin flag), which accounts can be read, the server version, and which optional data is available. email and isAdmin describe the signed-in user; email is null with a note when the caller is the service credential; for an account owner or member (a chat-only connection) isAdmin is false and accounts and optionalData are null with a note; accounts are those the server's service credential can read, or null if they could not be fetched (see notes). optionalData.qualityMetrics is true when the Quality metrics are switched on; optionalData.oneShotEvidence is true when pull requests carry the one-shot-evidence `verdictOutcome` field. A null value means it could not be determined (see notes). Call this first to learn what other tools can answer.",
  inputSchema: z.object({}),
  readOnlyHint: true,
  exampleQuestion: "Who am I signed in as, and what can I ask about?",
  exampleInput: {},
  rowFields: [
    "email",
    "isAdmin",
    "accounts",
    "serverVersion",
    "optionalData.qualityMetrics",
    "optionalData.oneShotEvidence",
  ],
  handler: async (args, ctx) => {
    const identity = ctx.identity ?? { kind: "service" as const };
    if (identity.kind === "user" && isMember(identity)) {
      return memberWhoami(args, identity, ctx.now);
    }
    rejectUnsupported("whoami", args, []);
    const notes: string[] = [ACCOUNTS_NOTE];
    if (identity.kind === "service") notes.unshift(SERVICE_IDENTITY_NOTE);
    let accounts: Account[] | null;
    try {
      accounts = await listAccounts(ctx);
    } catch {
      accounts = null;
      notes.push(
        "accounts is unknown: the metrics service could not be queried.",
      );
    }
    const qualityMetrics = await probe(
      () => ctx.metrics.get("/metrics/quality/plan"),
      "qualityMetrics is unknown: the metrics service could not be queried.",
      notes,
    );
    const oneShotEvidence = await evidenceAvailable(ctx, notes);
    return buildEnvelope({
      data: {
        email: identity.kind === "user" ? identity.email : null,
        isAdmin: identity.kind === "user" ? identity.admin === true : null,
        accounts,
        serverVersion: pkg.version,
        optionalData: { qualityMetrics, oneShotEvidence },
      },
      asOf: ctx.now().toISOString(),
      notes,
    });
  },
});

export const accountsListTool = defineTool({
  name: "accounts_list",
  description:
    "List the accounts you may see, with id and name. Use the id or exact name as the `account` input of other tools.",
  inputSchema: z.object({}),
  readOnlyHint: true,
  exampleQuestion: "Which accounts can I look at?",
  exampleInput: {},
  rowFields: ["id", "name"],
  handler: async (args, ctx) => {
    rejectUnsupported("accounts_list", args, []);
    const accounts = await listAccounts(ctx);
    return buildEnvelope({
      data: accounts.map(({ id, name }) => ({ id, name })),
      asOf: ctx.now().toISOString(),
      total: accounts.length,
    });
  },
});
