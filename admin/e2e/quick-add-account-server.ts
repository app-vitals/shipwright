/**
 * admin/e2e/quick-add-account-server.ts
 * E2E server for the quick-add account choice (multi-account-3.2).
 *
 * The coding admin UI over in-memory doubles (the smoke-test fixtures) with a
 * two-account deployment and a fake task-store create that behaves like the
 * real one for admin tokens: a repo in one account lands there, a repo in
 * several accounts asks for an account (AccountChoiceRequiredError) unless
 * `?accountId=` names one.
 *
 * Usage: ADMIN_E2E_PORT=3492 bun run admin/e2e/quick-add-account-server.ts
 *   GET /health      → 200
 *   GET /e2e/created → the creates recorded so far ({ title, accountId }[])
 *   GET /e2e/cookie  → an admin session cookie value for the fixtures' secret
 */

import { makeSessionCookie } from "@app-vitals/agent-admin/admin-ui.fixtures";
import { Hono } from "hono";
import {
  createCodingTestApp,
  makeCodingMockDeps,
} from "../src/coding/admin-ui-coding.fixtures.ts";
import { AccountChoiceRequiredError } from "../src/coding/task-store-fetchers.ts";

const port = Number(process.env.ADMIN_E2E_PORT ?? 3492);

const ACCOUNTS = [
  { id: "acme-a", name: "Acme A" },
  { id: "acme-b", name: "Acme B" },
];
const REPO_ACCOUNTS: Record<string, string[]> = {
  "org/repo-a": ["acme-a"],
  "org/repo-shared": ["acme-a", "acme-b"],
};

const created: { title: unknown; accountId: string }[] = [];

const app = new Hono();
app.get("/health", (c) => c.json({ status: "ok" }));
app.get("/e2e/created", (c) => c.json(created));
app.get("/e2e/cookie", async (c) => c.text(await makeSessionCookie()));
app.route(
  "/",
  createCodingTestApp(
    makeCodingMockDeps({
      fetchTaskStoreTasks: async () => ({ tasks: [], total: 0, limit: 50 }),
      listAccounts: async () => ACCOUNTS,
      createTask: async (body, accountId) => {
        const candidates = REPO_ACCOUNTS[String(body.repo)] ?? [];
        const chosen =
          accountId ?? (candidates.length === 1 ? candidates[0] : undefined);
        if (!chosen) {
          throw new AccountChoiceRequiredError(
            `repos resolve to more than one account: ${String(body.repo)}`,
            candidates,
          );
        }
        created.push({ title: body.title, accountId: chosen });
        return { id: `T-${created.length}` };
      },
    }),
  ),
);

Bun.serve({ port, fetch: app.fetch });
console.log(`[quick-add-account-e2e] listening on ${port}`);
