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
import { defineTool, type ToolContext } from "./tool-module.ts";

/**
 * The server reads metrics with one service API key and the caller's identity
 * does not reach ToolContext yet, so `/metrics/me` cannot say who the caller
 * is: for an API key without `?userId=` it answers email null, admin false and
 * every account. Until identity is forwarded, report it as unknown instead.
 */
const IDENTITY_NOTE =
  "email and isAdmin are unknown: this server reads with its own service credential and does not yet know which user is calling.";
const ACCOUNTS_NOTE =
  "accounts lists every account this server's service credential can read; it is not filtered to the calling user.";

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
    "Say who you are signed in as (email, admin flag), which accounts can be read, the server version, and which optional data is available. email and isAdmin are null until the server can identify the calling user (see notes); accounts are those the server's service credential can read, or null if they could not be fetched (see notes). optionalData.qualityMetrics is true when the Quality metrics are switched on; optionalData.oneShotEvidence is true when pull requests carry the one-shot-evidence `verdictOutcome` field. A null value means it could not be determined (see notes). Call this first to learn what other tools can answer.",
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
    rejectUnsupported("whoami", args, []);
    const notes: string[] = [IDENTITY_NOTE, ACCOUNTS_NOTE];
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
        email: null,
        isAdmin: null,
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
