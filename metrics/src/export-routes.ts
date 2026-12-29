/**
 * metrics/src/export-routes.ts
 * The five session-only CSV export routes, `/metrics/export/<group>`.
 *
 * Mounted under /metrics/*, so they inherit combined auth and account scoping
 * (a member's other account is 403); createExportSessionGuard then refuses a
 * bearer-only caller. The body streams from the provider's fresh reads. An
 * all-accounts export (platform admin) runs one scoped read per account and
 * prepends an `account` column; a single-account export has none.
 */

import type { Hono } from "hono";
import { resolveDateRangeForMeta, validateCustomRange } from "./formatters.ts";
import type { AccountsClient } from "./lib/accounts-client.ts";
import type { AuthEnv } from "./lib/api-auth.ts";
import { type CsvCell, csvStream } from "./lib/csv.ts";
import type { createExportSessionGuard } from "./lib/export-guard.ts";
import {
  accountOnly,
  DASHBOARD_TZ,
  EXPORT_COLUMNS,
  EXPORT_GROUPS,
  type ExportGroup,
  type MetricsProvider,
  QUALITY_EXPORT_COLUMNS,
  QUALITY_EXPORT_GROUPS,
  type QualityExportGroup,
  type QueryDateRange,
} from "./metrics-provider.ts";
import { DateRangeQuerySchema } from "./schemas.ts";
import type { DateRange } from "./types.ts";

const dateFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: DASHBOARD_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** File-name-safe token. */
function slug(s: string): string {
  return s.replace(/[^A-Za-z0-9_.-]/g, "_");
}

export function registerExportRoutes(
  app: Hono<AuthEnv>,
  deps: {
    provider: MetricsProvider;
    accountsClient: AccountsClient;
    exportSessionGuard: ReturnType<typeof createExportSessionGuard>;
    /** Quality export groups register only while the Quality tab switch is on. */
    qualityTabEnabled?: boolean;
  },
): void {
  const { provider, accountsClient, exportSessionGuard } = deps;

  const groups: {
    group: ExportGroup | QualityExportGroup;
    columns: readonly string[];
  }[] = EXPORT_GROUPS.map((group) => ({
    group,
    columns: EXPORT_COLUMNS[group],
  }));
  if (deps.qualityTabEnabled) {
    for (const group of QUALITY_EXPORT_GROUPS) {
      groups.push({ group, columns: QUALITY_EXPORT_COLUMNS[group] });
    }
  }

  for (const { group, columns: groupColumns } of groups) {
    // Only the skipped-steps list answers for a single day (from = to).
    const allowOneDay = group === "quality/adherence-skipped";
    app.get(`/metrics/export/${group}`, exportSessionGuard, async (c) => {
      const parsed = DateRangeQuerySchema.safeParse(c.req.query());
      if (!parsed.success) {
        return c.json(
          {
            error: parsed.error.issues
              .map((i) => `${i.path.join(".")}: ${i.message}`)
              .join(", "),
          },
          400,
        );
      }
      const { preset, from, to } = parsed.data;
      if ((from && !to) || (!from && to)) {
        return c.json({ error: "custom range requires both from and to" }, 400);
      }
      if (from && to) {
        const rangeError = validateCustomRange(from, to, undefined, {
          allowOneDay,
        });
        if (rangeError) return c.json({ error: rangeError }, 400);
      }
      if (!provider.exportRows) {
        return c.json({ error: "exports not supported" }, 501);
      }

      const range: QueryDateRange =
        preset ?? (from && to ? ({ from, to } as DateRange) : "today");
      const meta = resolveDateRangeForMeta(preset, from, to);
      const accountSel = c.get("accountId");
      const single = typeof accountSel === "string";
      // All-accounts: read per account so each row can name its account.
      const accountIds = single
        ? [accountSel]
        : (await accountsClient.listAccounts()).map((a) => a.id);

      const exportRows = provider.exportRows.bind(provider);
      const columns = single ? [...groupColumns] : ["account", ...groupColumns];
      async function* rows(): AsyncGenerator<CsvCell[]> {
        if (single) {
          yield* exportRows(accountOnly(accountSel), group, range);
        } else if (accountIds.length === 0) {
          for await (const r of exportRows(accountOnly(null), group, range))
            yield ["", ...r];
        } else {
          for (const id of accountIds) {
            for await (const r of exportRows(accountOnly(id), group, range))
              yield [id, ...r];
          }
        }
      }

      const name = `shipwright-${slug(group)}-${slug(single ? accountSel : "all")}-${dateFmt.format(new Date(meta.from))}_to_${dateFmt.format(new Date(meta.to))}.csv`;
      return new Response(csvStream(columns, rows()), {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${name}"`,
          "Cache-Control": "no-store",
        },
      });
    });
  }
}

export type { ExportGroup, QualityExportGroup };
