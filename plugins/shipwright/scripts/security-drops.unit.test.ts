import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as record } from "./cron-run-recorder.ts";
import { DROP_REASONS, dropMetrics, parseTally } from "./security-drops.ts";

const tally = {
  recorded: 2,
  dropped: [
    { entry: "authn_authz_boundary", reason: "declared_public" },
    { entry: "authn_authz_boundary", reason: "check_present" },
    { entry: "secrets_in_logs", reason: "check_present" },
  ],
};

describe("dropMetrics", () => {
  it("counts drops per reason as flat numbers, zeros included", () => {
    const m = dropMetrics(tally);
    expect(m).toMatchObject({
      candidates: 5,
      dropped: 3,
      "dropped.declared_public": 1,
      "dropped.check_present": 2,
      "dropped.unconfirmed": 0,
    });
    for (const r of DROP_REASONS) expect(m[`dropped.${r}`]).toBeNumber();
    for (const v of Object.values(m)) expect(v).toBeNumber();
  });

  it("never copies text from a candidate into a key or value", () => {
    const leaky = parseTally(
      JSON.stringify({
        recorded: 0,
        dropped: [
          {
            entry: "x",
            reason: "value is PLANTED-VALUE",
            note: "PLANTED-VALUE",
          },
        ],
      }),
    );
    const m = dropMetrics(leaky);
    expect(JSON.stringify(m)).not.toContain("PLANTED-VALUE");
    expect(m["dropped.other"]).toBe(1);
  });
});

describe("parseTally", () => {
  it("rejects a malformed file without echoing it", () => {
    for (const bad of [
      "{PLANTED",
      "[]",
      '{"recorded":-1,"dropped":[]}',
      '{"recorded":1}',
    ]) {
      let message = "";
      try {
        parseTally(bad);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toContain("tally");
      expect(message).not.toContain("PLANTED");
    }
  });
});

describe("drop counts reach the stored run", () => {
  it("cron-run-recorder posts them in the run's metrics", async () => {
    const dir = mkdtempSync(join(tmpdir(), "drops-"));
    const file = join(dir, "result.json");
    writeFileSync(
      file,
      JSON.stringify({
        outcome: "no_op",
        metrics: { new: 0, ...dropMetrics(tally) },
      }),
    );
    const posts: { path: string; body: { metrics: Record<string, number> } }[] =
      [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push({
          path: new URL(url).pathname,
          body: JSON.parse(String(init.body)),
        });
        return Response.json({}, { status: 201 });
      }
      return url.includes("/cron-runs/latest")
        ? new Response("", { status: 404 })
        : Response.json({ findings: [] });
    }) as unknown as typeof fetch;
    const code = await record(
      [
        "record",
        "--cron",
        "security-patrol",
        "--repo",
        "acme/shop",
        "--commit",
        "abc",
        "--result",
        file,
      ],
      {
        fetchFn,
        clock: { now: () => new Date("2026-01-05T00:00:00Z") },
        baseUrl: "http://store.test",
        token: "t",
        accountId: "acct",
        readFile: () => null,
        deleteFile: () => {},
        log: () => {},
      },
    );
    rmSync(dir, { recursive: true });
    expect(code).toBe(0);
    const run = posts.find((p) => p.path === "/cron-runs");
    expect(run?.body.metrics).toMatchObject({
      candidates: 5,
      dropped: 3,
      "dropped.declared_public": 1,
      "dropped.check_present": 2,
    });
  });
});
