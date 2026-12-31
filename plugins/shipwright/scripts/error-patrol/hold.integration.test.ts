/**
 * Integration test: a finding the fix step holds (the account owner's error, or
 * an outside service's) stays held across scans and is released when its reason
 * no longer applies. Recorded Sentry responses; a stateful fake task store
 * shares one injected fetch with the `hold` subcommand.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSubcommand } from "./cli.ts";
import { parseHolds, runHold } from "./hold.ts";
import { selectProvider } from "./provider.ts";
import { runQuietClose } from "./quiet-close.ts";
import { type PriorFinding, scanRepo } from "./repo-filter.ts";

const STORE = "http://store.test";
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-27T12:00:00Z");
const SENTRY = { SENTRY_ORG: "o", SENTRY_AUTH_TOKEN: "t" };

interface RecordedIssue {
  id: string;
  culprit: string;
  count: string;
  userCount: number;
  lastSeen: string;
}

const recorded = (): RecordedIssue[] =>
  JSON.parse(
    readFileSync(
      join(import.meta.dir, "fixtures", "sentry-issues-owner.json"),
      "utf8",
    ),
  );

/** Task store keeping findings between scans, plus the provider endpoints. */
function world() {
  const findings = new Map<string, PriorFinding>();
  const issues = recorded();
  const writes: unknown[] = [];

  const upsert = (rows: PriorFinding[]) => {
    for (const row of rows) {
      const prev = findings.get(row.fingerprint);
      findings.set(row.fingerprint, {
        ...prev,
        ...row,
        detail: row.detail ?? prev?.detail,
        taskId: row.taskId === undefined ? prev?.taskId : row.taskId,
      });
    }
  };

  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== STORE) {
      return init?.method === "PUT"
        ? Response.json({ status: "resolved" })
        : Response.json(issues);
    }
    if (url.pathname === "/patrol-findings") {
      return Response.json({
        findings: [...findings.values()].filter(
          (f) => f.status === url.searchParams.get("status"),
        ),
        nextCursor: null,
      });
    }
    if (url.pathname === "/patrol-findings/batch") {
      const body = JSON.parse(String(init?.body));
      writes.push(body);
      upsert(body.findings);
      return Response.json({ findings: [] });
    }
    if (url.pathname === "/tasks")
      return Response.json({ tasks: [], nextCursor: null });
    return new Response("missing", { status: 404 });
  }) as unknown as typeof fetch;

  const provider = selectProvider(SENTRY, fetchFn);
  if (!provider) throw new Error("no provider");
  const store = { baseUrl: STORE, token: "tok", fetchFn };

  const scan = async (now = NOW) => {
    const result = await scanRepo(provider, {
      repo: "acme/api",
      projectRepoMap: { api: "acme/api" },
      prior: [...findings.values()],
      now: () => now,
    });
    upsert(result.findings);
    return result;
  };

  const hold = (holds: Record<string, unknown>, dryRun = false) =>
    runHold(
      {
        cronId: "error-patrol",
        repo: "acme/api",
        holds: parseHolds(holds),
        dryRun,
        now: () => NOW,
      },
      store,
    );

  const get = (id: string) => {
    const f = findings.get(id);
    if (!f) throw new Error(`no finding ${id}`);
    return f;
  };
  const issue = (id: string) => {
    const i = issues.find((x) => x.id === id);
    if (!i) throw new Error(`no issue ${id}`);
    return i;
  };

  return {
    findings,
    issues,
    writes,
    fetchFn,
    provider,
    store,
    scan,
    hold,
    get,
    issue,
    upsert,
  };
}

const LOGIN = {
  kind: "owner",
  reason: "The calendar login is rejected; the account owner must reconnect it",
  errorKey: "login-rejected:calendar",
  account: "account-a",
  agent: "agent-a",
};
const OUTAGE = {
  kind: "outside",
  reason: "Provider outage; the sync already retries and shows a plain message",
};

async function held() {
  const w = world();
  await w.scan();
  expect(w.get("2001").status).toBe("open");
  await w.hold({ "2001": LOGIN, "2002": OUTAGE });
  return w;
}

describe("a held finding stays held", () => {
  it("records the reason, agent and account, and two scans keep it tracking", async () => {
    const w = await held();
    expect(w.get("2001")).toMatchObject({ status: "tracking" });
    expect(w.get("2001").detail).toMatchObject({
      heldReason: "owner",
      heldBecause: LOGIN.reason,
      errorKey: LOGIN.errorKey,
      account: "account-a",
      agent: "agent-a",
      heldAt: new Date(NOW).toISOString(),
    });
    expect(w.get("2001").detail?.openedReason).toBeUndefined();

    for (const at of [NOW + DAY, NOW + 2 * DAY]) {
      w.issue("2001").count = String(Number(w.issue("2001").count) + 5);
      const r = await w.scan(at);
      expect(r.metrics).toMatchObject({ new: 0, regressed: 0, held: 2 });
      expect(r.outcome).toBe("no_op");
      expect(w.get("2001").status).toBe("tracking");
      expect(w.get("2001").detail).toMatchObject({
        heldReason: "owner",
        heldBecause: LOGIN.reason,
        account: "account-a",
      });
      expect(w.get("2002").detail?.heldReason).toBe("outside");
    }
  });

  it("stays held when it goes quiet, is closed as quiet, and opens on return", async () => {
    const w = await held();
    const later = NOW + 20 * DAY;
    await w.scan(later);
    expect(w.get("2001").detail?.heldReason).toBe("owner");

    const closed = await runQuietClose(
      {
        provider: w.provider,
        cronId: "error-patrol",
        repo: "acme/api",
        now: () => later,
      },
      w.store,
    );
    expect(closed.closed).toContain("2001");
    expect(w.get("2001").status).toBe("resolved");

    w.issue("2001").lastSeen = new Date(later).toISOString();
    await w.scan(later);
    expect(w.get("2001")).toMatchObject({ status: "open" });
    expect(w.get("2001").detail?.openedReason).toBe("returned");
  });
});

describe("a held finding is released when its reason no longer applies", () => {
  it("opens an owner-held error once it affects 10 users", async () => {
    const w = await held();
    w.issue("2001").userCount = 9;
    await w.scan();
    expect(w.get("2001").status).toBe("tracking");

    w.issue("2001").userCount = 10;
    await w.scan(NOW + DAY);
    expect(w.get("2001").status).toBe("open");
    expect(w.get("2001").detail).toMatchObject({
      openedReason: "many_accounts",
      errorKey: LOGIN.errorKey,
    });
    expect(w.get("2001").detail?.heldReason).toBeUndefined();

    // It stays open, with the same reason, on the next scan.
    await w.scan(NOW + 2 * DAY);
    expect(w.get("2001").detail?.openedReason).toBe("many_accounts");
  });

  it("opens every finding of one configuration error at 10 separate accounts", async () => {
    const w = await held();
    const other = (n: number): PriorFinding => ({
      fingerprint: `3${n}`,
      status: "tracking",
      detail: {
        heldReason: "owner",
        heldBecause: LOGIN.reason,
        errorKey: LOGIN.errorKey,
        // Only the agent id: what an error carries before account names do.
        agent: `agent-${n}`,
      },
    });
    const add = (n: number) => {
      w.upsert([other(n)]);
      w.issues.push({ ...w.issue("2001"), id: `3${n}`, userCount: 1 });
    };
    for (let n = 1; n <= 8; n++) add(n);
    await w.scan();
    expect(w.get("2001").status).toBe("tracking");

    add(9);
    await w.scan(NOW + DAY);
    for (const id of ["2001", "31", "39"]) {
      expect(w.get(id).status).toBe("open");
      expect(w.get(id).detail?.openedReason).toBe("many_accounts");
    }
    // The outside hold is a different error and stays held.
    expect(w.get("2002").status).toBe("tracking");
  });

  it("keeps an outside hold at many users, and releases it when the failure moves", async () => {
    const w = await held();
    w.issue("2002").userCount = 500;
    await w.scan();
    expect(w.get("2002").status).toBe("tracking");

    w.issue("2002").culprit = "src/pages/agenda.tsx in render";
    await w.scan(NOW + DAY);
    expect(w.get("2002").status).toBe("open");
    expect(w.get("2002").detail?.openedReason).toBe("moved");
  });
});

describe("the hold write", () => {
  it("keeps the scan's detail, so a move is seen by the very next scan", async () => {
    const w = await held();
    expect(w.get("2001").detail).toMatchObject({
      culprit: "src/sync/calendar.ts in connect",
      shortId: "API-7G",
      count: 31,
    });

    w.issue("2001").culprit = "src/pages/agenda.tsx in render";
    await w.scan(NOW + DAY);
    expect(w.get("2001").status).toBe("open");
    expect(w.get("2001").detail?.openedReason).toBe("moved");
  });

  it("holds only open findings with no task, and writes nothing on a dry run", async () => {
    const w = world();
    await w.scan();
    w.upsert([{ ...w.get("2002"), taskId: "error-2002" }]);

    const dry = await w.hold({ "2001": LOGIN }, true);
    expect(dry).toEqual({ held: [], wouldHold: ["2001"], skipped: [] });
    expect(w.writes).toEqual([]);

    const r = await w.hold({ "2001": LOGIN, "2002": OUTAGE, "9999": OUTAGE });
    expect(r.held).toEqual(["2001"]);
    expect(r.skipped.sort()).toEqual(["2002", "9999"]);
    expect(w.get("2002").status).toBe("open");
    expect(JSON.stringify(w.writes)).not.toContain("taskId");
  });

  it("never holds a reliability finding", async () => {
    const w = world();
    const id = "reliability-eviction_count-api-00000000";
    w.upsert([{ fingerprint: id, status: "open" }]);
    const r = await w.hold({ [id]: OUTAGE });
    expect(r).toEqual({ held: [], wouldHold: [], skipped: [id] });
    expect(w.writes).toEqual([]);
  });

  it("rejects a hold without a reason, or an owner hold without an error key", () => {
    expect(() => parseHolds({ a: { kind: "owner", reason: "x" } })).toThrow();
    expect(() => parseHolds({ a: { kind: "outside", reason: " " } })).toThrow();
    expect(() => parseHolds({ a: { kind: "code", reason: "x" } })).toThrow();
    expect(() => parseHolds([])).toThrow();
    expect(parseHolds({ a: OUTAGE })).toEqual({ a: OUTAGE as never });
  });

  const argv = ["bun", "cli.ts", "hold", "--repo", "acme/api"];
  const env = {
    SHIPWRIGHT_TASK_STORE_URL: STORE,
    SHIPWRIGHT_TASK_STORE_TOKEN: "tok",
    SHIPWRIGHT_AGENT_ID: "agent-a",
    SHIPWRIGHT_ACCOUNT_ID: "account-a",
  };
  const holdsFile = () => {
    const dir = mkdtempSync(join(tmpdir(), "holds-"));
    const file = join(dir, "holds.json");
    writeFileSync(file, JSON.stringify({ "2001": LOGIN }));
    return { dir, file };
  };

  it("fails `cli.ts hold` and leaves the finding open when the store write fails", async () => {
    const w = world();
    await w.scan();
    const { dir, file } = holdsFile();
    const failing = (async (input: RequestInfo | URL, init?: RequestInit) =>
      new URL(String(input)).pathname === "/patrol-findings/batch"
        ? new Response("boom", { status: 500 })
        : w.fetchFn(input, init)) as unknown as typeof fetch;
    const r = await runSubcommand([...argv, "--holds", file], env, failing);
    rmSync(dir, { recursive: true });
    expect(r).toMatchObject({ code: 1, stdout: "" });
    expect(r.stderr).toContain("HTTP 500");
    expect(w.get("2001").status).toBe("open");
  });

  it("runs as `cli.ts hold` with the holds file", async () => {
    const w = world();
    await w.scan();
    const { dir, file } = holdsFile();
    const r = await runSubcommand([...argv, "--holds", file], env, w.fetchFn);
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(r.stdout).held).toEqual(["2001"]);

    expect((await runSubcommand(argv, env, w.fetchFn)).code).toBe(2);
    expect(
      (await runSubcommand([...argv, "--holds", file], {}, w.fetchFn)).code,
    ).toBe(2);
    rmSync(dir, { recursive: true });
  });

  it("reads and writes under the given cron, repo and account", async () => {
    const w = world();
    await w.scan();
    const { dir, file } = holdsFile();
    const reads: URLSearchParams[] = [];
    const recording = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/patrol-findings") reads.push(url.searchParams);
      return w.fetchFn(input, init);
    }) as unknown as typeof fetch;
    const r = await runSubcommand(
      [...argv, "--holds", file, "--cron", "custom-cron"],
      { ...env, SHIPWRIGHT_AGENT_ID: undefined },
      recording,
    );
    rmSync(dir, { recursive: true });
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect(reads.map((q) => [q.get("cronId"), q.get("repo")])).toEqual([
      ["custom-cron", "acme/api"],
    ]);
    expect(w.writes).toHaveLength(1);
    expect(w.writes[0]).toMatchObject({
      cronId: "custom-cron",
      repo: "acme/api",
      accountId: "account-a",
    });
  });
});
