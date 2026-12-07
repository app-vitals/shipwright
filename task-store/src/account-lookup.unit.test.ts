/**
 * task-store/src/account-lookup.unit.test.ts
 * multi-account-3.2: choosing the account for admin-created work from the
 * admin account lookup by repo (fake lookups injected), and the HTTP lookup
 * client (fetch injected — no global override).
 */

import { describe, expect, it } from "bun:test";
import {
  type AccountLookup,
  type AccountRepoLookupResult,
  chooseAccountForRepos,
  createAccountLookup,
  createStandaloneAccountLookup,
  parseStandaloneAccountId,
  resolveAccountLookupFromEnv,
} from "./account-lookup.ts";
import { AccountChoiceRequiredError } from "./errors.ts";

function fakeLookup(
  byRepo: Record<string, string[]>,
  single: string | null = null,
): AccountLookup & { calls: string[][] } {
  const calls: string[][] = [];
  const fn = async (repos: string[]): Promise<AccountRepoLookupResult> => {
    calls.push(repos);
    return {
      repos: repos.map((repo) => ({ repo, accountIds: byRepo[repo] ?? [] })),
      singleAccount: single !== null,
      singleAccountId: single,
    };
  };
  return Object.assign(fn, { calls });
}

async function choiceError(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(AccountChoiceRequiredError);
    return err as AccountChoiceRequiredError;
  }
  throw new Error("expected AccountChoiceRequiredError");
}

describe("chooseAccountForRepos", () => {
  it("uses the only account of a single-account deployment without matching repos", async () => {
    const lookup = fakeLookup({}, "acme-a");
    expect(await chooseAccountForRepos(lookup, ["org/repo-x"])).toBe("acme-a");
    expect(await chooseAccountForRepos(lookup, [])).toBe("acme-a");
  });

  it("uses the account every repo resolves to", async () => {
    const lookup = fakeLookup({
      "org/repo-a": ["acme-a"],
      "org/repo-b": ["acme-a"],
    });
    expect(
      await chooseAccountForRepos(lookup, [
        "org/repo-a",
        "org/repo-b",
        "org/repo-a",
      ]),
    ).toBe("acme-a");
    // Duplicates collapse before the lookup.
    expect(lookup.calls).toEqual([["org/repo-a", "org/repo-b"]]);
  });

  it("rejects repos spanning accounts, naming each repo and its account", async () => {
    const lookup = fakeLookup({
      "org/repo-a": ["acme-a"],
      "org/repo-b": ["acme-b"],
    });
    const err = await choiceError(
      chooseAccountForRepos(lookup, ["org/repo-a", "org/repo-b"]),
    );
    expect(err.statusCode).toBe(422);
    expect(err.message).toContain("org/repo-a");
    expect(err.message).toContain("org/repo-b");
    expect(err.message).toContain("accountId");
    expect(err.details).toEqual({
      reason: "multiple_accounts",
      accountIds: ["acme-a", "acme-b"],
      repos: [
        { repo: "org/repo-a", accountIds: ["acme-a"] },
        { repo: "org/repo-b", accountIds: ["acme-b"] },
      ],
    });
  });

  it("rejects a repo listed in several accounts with those accounts as the choices", async () => {
    const lookup = fakeLookup({ "org/repo-a": ["acme-a", "acme-b"] });
    const err = await choiceError(
      chooseAccountForRepos(lookup, ["org/repo-a"]),
    );
    expect(err.statusCode).toBe(422);
    expect(err.details.reason).toBe("multiple_accounts");
    expect(err.details.accountIds).toEqual(["acme-a", "acme-b"]);
    expect(err.message).toContain("org/repo-a");
  });

  it("rejects when no account lists a repo", async () => {
    const lookup = fakeLookup({ "org/repo-a": ["acme-a"] });
    const err = await choiceError(
      chooseAccountForRepos(lookup, ["org/repo-a", "org/repo-z"]),
    );
    expect(err.statusCode).toBe(422);
    expect(err.details.reason).toBe("no_account");
    expect(err.message).toContain("org/repo-z");
    expect(err.details.accountIds).toEqual(["acme-a"]);
  });

  it("rejects work with no repo in a deployment with several accounts", async () => {
    const err = await choiceError(chooseAccountForRepos(fakeLookup({}), []));
    expect(err.statusCode).toBe(422);
    expect(err.details.reason).toBe("no_repos");
  });

  it("asks (503) when the lookup fails — never the default account", async () => {
    const failing: AccountLookup = async () => {
      throw new Error("connection refused");
    };
    const err = await choiceError(
      chooseAccountForRepos(failing, ["org/repo-a"]),
    );
    expect(err.statusCode).toBe(503);
    expect(err.details.reason).toBe("lookup_failed");
    expect(err.message).toContain("accountId");
  });
});

describe("createAccountLookup", () => {
  it("POSTs the repos to /account-lookup/by-repos with the admin key", async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const lookup = createAccountLookup("http://admin.test/", "key-1", {
      fetch: (async (url: string, init?: RequestInit) => {
        seen.push({ url, init });
        return Response.json({
          repos: [{ repo: "org/repo-a", accountIds: ["acme-a"] }],
          singleAccount: false,
          singleAccountId: null,
        });
      }) as unknown as typeof fetch,
    });
    const result = await lookup(["org/repo-a"]);
    expect(result.repos).toEqual([
      { repo: "org/repo-a", accountIds: ["acme-a"] },
    ]);
    expect(seen[0]?.url).toBe("http://admin.test/account-lookup/by-repos");
    expect(seen[0]?.init?.method).toBe("POST");
    const headers = (seen[0]?.init?.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer key-1");
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({
      repos: ["org/repo-a"],
    });
  });

  it("rejects on a non-2xx status", async () => {
    const lookup = createAccountLookup("http://admin.test", "k", {
      fetch: (async () =>
        new Response("nope", { status: 403 })) as unknown as typeof fetch,
    });
    await expect(lookup(["org/repo-a"])).rejects.toThrow("403");
  });

  it("rejects a malformed body", async () => {
    const lookup = createAccountLookup("http://admin.test", "k", {
      fetch: (async () =>
        Response.json({ repos: "x" })) as unknown as typeof fetch,
    });
    await expect(lookup(["org/repo-a"])).rejects.toThrow("malformed");
  });
});

describe("parseStandaloneAccountId", () => {
  it("is undefined when unset or blank", () => {
    expect(parseStandaloneAccountId(undefined)).toBeUndefined();
    expect(parseStandaloneAccountId("")).toBeUndefined();
    expect(parseStandaloneAccountId("   ")).toBeUndefined();
  });

  it("trims a configured value", () => {
    expect(parseStandaloneAccountId("  acme ")).toBe("acme");
  });
});

describe("createStandaloneAccountLookup", () => {
  it("answers every repo set with the configured single account", async () => {
    const lookup = createStandaloneAccountLookup("acme");
    expect(await chooseAccountForRepos(lookup, [])).toBe("acme");
    expect(await chooseAccountForRepos(lookup, ["o/a", "o/b"])).toBe("acme");
  });
});

describe("resolveAccountLookupFromEnv", () => {
  const warnings: string[] = [];
  const warn = (m: string) => warnings.push(m);
  const noFetch = { fetch: (async () => new Response("{}")) as never };

  it("uses the admin lookup when URL and key are set, ignoring the account id", () => {
    const r = resolveAccountLookupFromEnv(
      {
        SHIPWRIGHT_TASK_STORE_AGENTS_URL: "http://admin",
        SHIPWRIGHT_TASK_STORE_AGENTS_API_KEY: "k",
        SHIPWRIGHT_TASK_STORE_ACCOUNT_ID: "acme",
      },
      warn,
      noFetch,
    );
    expect(r.mode).toBe("admin");
    expect(r.lookup).toBeDefined();
  });

  it("uses the configured account in standalone mode", async () => {
    const r = resolveAccountLookupFromEnv(
      { SHIPWRIGHT_TASK_STORE_ACCOUNT_ID: " acme " },
      warn,
    );
    expect(r.mode).toBe("standalone");
    expect(r.accountId).toBe("acme");
    expect(r.lookup && (await chooseAccountForRepos(r.lookup, []))).toBe(
      "acme",
    );
  });

  it("falls back to default (no lookup) and warns when nothing is configured", () => {
    warnings.length = 0;
    const r = resolveAccountLookupFromEnv({}, warn);
    expect(r.mode).toBe("default");
    expect(r.lookup).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("SHIPWRIGHT_TASK_STORE_ACCOUNT_ID");
  });

  it("treats a blank account id as unset", () => {
    const r = resolveAccountLookupFromEnv(
      { SHIPWRIGHT_TASK_STORE_ACCOUNT_ID: "  " },
      warn,
    );
    expect(r.mode).toBe("default");
  });
});
