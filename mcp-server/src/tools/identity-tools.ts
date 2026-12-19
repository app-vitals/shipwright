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

interface MeBody {
  userId?: unknown;
  email?: unknown;
  isPlatformAdmin?: unknown;
  accounts?: { id?: unknown; name?: unknown }[];
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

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
    return "verdict" in row;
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
    "Say who you are signed in as (email, admin flag), which accounts you may see, the server version, and which optional data is available. optionalData.qualityMetrics is true when the Quality metrics are switched on; optionalData.oneShotEvidence is true when pull requests carry the one-shot-evidence `verdict` field. A null value means it could not be determined (see notes). Call this first to learn what other tools can answer.",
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
    const notes: string[] = [];
    const me = ((await ctx.metrics.get("/metrics/me")) ?? {}) as MeBody;
    const accounts: Account[] = (me.accounts ?? [])
      .filter((a) => typeof a.id === "string" && typeof a.name === "string")
      .map((a) => ({ id: a.id as string, name: a.name as string }));
    const qualityMetrics = await probe(
      () => ctx.metrics.get("/metrics/quality/plan"),
      "qualityMetrics is unknown: the metrics service could not be queried.",
      notes,
    );
    const oneShotEvidence = await evidenceAvailable(ctx, notes);
    return buildEnvelope({
      data: {
        email: str(me.email),
        isAdmin: me.isPlatformAdmin === true,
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
