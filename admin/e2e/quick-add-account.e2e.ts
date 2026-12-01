/**
 * admin/e2e/quick-add-account.e2e.ts
 * Admin UI — quick-add account choice E2E (multi-account-3.2).
 *
 * In a two-account deployment an admin adds a task for a repo both accounts
 * use: leaving Account on "Auto (by repo)" gets the "Choose an account"
 * error; picking an account in the select creates the task there.
 *
 * Architecture: spawns admin/e2e/quick-add-account-server.ts (coding admin UI
 * over in-memory doubles and a fake task-store create) via Bun.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";

const PORT = 3492;
const BASE_URL = `http://localhost:${PORT}`;
const __dirname = dirname(fileURLToPath(import.meta.url));

let serverProcess: ChildProcess | null = null;

async function waitForServer(url: string, maxWaitMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      // Not ready yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Server at ${url} did not start within ${maxWaitMs}ms`);
}

test.beforeAll(async () => {
  serverProcess = spawn(
    "bun",
    ["run", resolve(__dirname, "quick-add-account-server.ts")],
    {
      env: { ...process.env, ADMIN_E2E_PORT: String(PORT) },
      stdio: "pipe",
      cwd: resolve(__dirname, "../.."),
    },
  );
  serverProcess.stderr?.on("data", (data: Buffer) => {
    const msg = data.toString().trim();
    if (msg) console.error("[quick-add-account-server]", msg);
  });
  await waitForServer(`${BASE_URL}/health`, 15_000);
});

test.afterAll(() => {
  serverProcess?.kill("SIGTERM");
  serverProcess = null;
});

async function signIn(page: Page): Promise<void> {
  const cookie = await (await fetch(`${BASE_URL}/e2e/cookie`)).text();
  await page.context().addCookies([
    {
      name: "admin_session",
      value: cookie,
      domain: "localhost",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
}

async function fillQuickAdd(page: Page, title: string, repo: string) {
  const form = page.locator("[data-quick-add] form");
  await form.locator('input[name="title"]').fill(title);
  await form.locator('input[name="repo"]').fill(repo);
  return form;
}

test("an admin chooses the account when the repo does not identify one", async ({
  page,
}) => {
  await signIn(page);
  await page.goto(`${BASE_URL}/admin/tasks`);

  const account = page.locator('[data-quick-add] select[name="accountId"]');
  await expect(account).toBeVisible();
  await expect(account.locator("option")).toHaveText([
    "Auto (by repo)",
    "Acme A",
    "Acme B",
  ]);

  // Auto on a repo both accounts use: the store asks for an account.
  let form = await fillQuickAdd(page, "Shared work", "org/repo-shared");
  await form.locator('button[type="submit"]').click();
  await expect(page.locator(".alert-error")).toContainText("Choose an account");
  let created = await (await fetch(`${BASE_URL}/e2e/created`)).json();
  expect(created).toEqual([]);

  // Picking an account creates the task there.
  form = await fillQuickAdd(page, "Shared work", "org/repo-shared");
  await form.locator('select[name="accountId"]').selectOption("acme-b");
  await form.locator('button[type="submit"]').click();
  await expect(page.locator(".alert-success")).toContainText("Task created.");
  created = await (await fetch(`${BASE_URL}/e2e/created`)).json();
  expect(created).toEqual([{ title: "Shared work", accountId: "acme-b" }]);
});
