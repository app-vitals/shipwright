import { describe, expect, it } from "bun:test";
import {
  CoverageResolutionError,
  type LookupListingResult,
  resolveAccountRepos,
  resolveCronScope,
} from "./system-cron-repo-source.ts";

const listing = (
  o: Partial<LookupListingResult> = {},
): LookupListingResult => ({
  configured: true,
  repos: [{ fullName: "acme/api", archived: false }],
  ...o,
});

describe("resolveAccountRepos", () => {
  it("uses the lookup listing when configured, without reading agent coverage", async () => {
    const l = listing();
    const listCalls: (string | null | undefined)[] = [];
    let covered = 0;
    const r = await resolveAccountRepos("acct-a", {
      lookup: {
        listRepositories: async (id) => {
          listCalls.push(id);
          return l;
        },
      },
      coveredRepos: async () => {
        covered++;
        return [];
      },
    });
    expect(r).toEqual({ source: "lookup", listing: l });
    expect(listCalls).toEqual(["acct-a"]);
    expect(covered).toBe(0);
  });

  it("falls back to agent coverage when lookup is absent", async () => {
    const r = await resolveAccountRepos("acct-a", {
      coveredRepos: async (id) => [`${id}/repo`],
    });
    expect(r).toEqual({ source: "agents", repos: ["acct-a/repo"] });
  });

  it("falls back to agent coverage when lookup is not configured", async () => {
    const r = await resolveAccountRepos("acct-a", {
      lookup: {
        listRepositories: async () => listing({ configured: false, repos: [] }),
      },
      coveredRepos: async () => ["acme/web"],
    });
    expect(r).toEqual({ source: "agents", repos: ["acme/web"] });
  });

  it("wraps a coveredRepos rejection in CoverageResolutionError", async () => {
    const boom = new Error("coverage down");
    const err = await resolveAccountRepos("acct-a", {
      coveredRepos: async () => {
        throw boom;
      },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(CoverageResolutionError);
    expect((err as CoverageResolutionError).original).toBe(boom);
    expect((err as Error).message).toBe("coverage down");
  });

  it("propagates a lookup rejection unwrapped", async () => {
    const boom = new Error("github down");
    const err = await resolveAccountRepos("acct-a", {
      lookup: {
        listRepositories: async () => {
          throw boom;
        },
      },
      coveredRepos: async () => [],
    }).catch((e) => e);
    expect(err).toBe(boom);
    expect(err).not.toBeInstanceOf(CoverageResolutionError);
  });
});

describe("resolveCronScope", () => {
  const repos = [
    { fullName: "acme/web", archived: false },
    { fullName: "acme/api", archived: false },
    { fullName: "acme/old", archived: true },
  ];

  it("'all' lists non-archived repos in listing order", () => {
    expect(
      resolveCronScope({ repoScope: "all" }, { state: "ready", repos }),
    ).toEqual(["acme/web", "acme/api"]);
  });

  it("treats a missing repoScope as 'all'", () => {
    expect(resolveCronScope({}, { state: "ready", repos })).toEqual([
      "acme/web",
      "acme/api",
    ]);
  });

  it("'all' is empty without a repo-bearing listing", () => {
    expect(resolveCronScope({ repoScope: "all" }, undefined)).toEqual([]);
    expect(resolveCronScope({ repoScope: "all" }, { state: "failed" })).toEqual(
      [],
    );
  });

  it("'selected' returns saved repos in saved order, not narrowed by a lookup listing", () => {
    expect(
      resolveCronScope(
        { repoScope: "selected", repos: ["acme/web", "other/x", "acme/api"] },
        { state: "ready", repos },
      ),
    ).toEqual(["acme/web", "other/x", "acme/api"]);
  });

  it("'selected' is narrowed to covered repos for an agent-sourced listing", () => {
    expect(
      resolveCronScope(
        { repoScope: "selected", repos: ["acme/web", "other/x", "acme/api"] },
        { state: "agents", repos },
      ),
    ).toEqual(["acme/web", "acme/api"]);
  });

  it("'selected' with no saved repos is empty", () => {
    expect(
      resolveCronScope(
        { repoScope: "selected", repos: null },
        { state: "agents", repos },
      ),
    ).toEqual([]);
  });
});
