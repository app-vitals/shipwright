import { describe, expect, it } from "bun:test";
import { SystemClock } from "./clock.ts";
import {
  ENV_GUIDANCE,
  guidanceDetails,
  renderGuidance,
} from "./environments-guidance.ts";
import {
  ENV_CHECK_IDS,
  type EnvCheckId,
  planTasks,
  type RepoIO,
  renderEnvironmentsDoc,
  scanRepo,
} from "./environments-scan.ts";
import { parseSuppressions } from "./suppressions.ts";

const io = (files: Record<string, string>): RepoIO => ({
  listFiles: () => Object.keys(files),
  readFile: (p) => files[p] ?? null,
});

const NODE = { "package.json": '{"name":"x"}' };

// Representative repos per check: one the detector accepts, one it rejects.
const CASES: Record<
  EnvCheckId,
  { accept: Record<string, string>; reject: Record<string, string> }
> = {
  lockfile: { accept: { ...NODE, "package-lock.json": "{}" }, reject: NODE },
  "tool-versions": { accept: { ...NODE, ".nvmrc": "20" }, reject: NODE },
  "preview-environment": {
    accept: {
      ...NODE,
      "compose.yml": "services: {}",
      ".github/workflows/p.yml": "run: docker compose up -d\nrun: bun run e2e",
    },
    reject: { ...NODE, "compose.yml": "services: {}" },
  },
  "structured-logging": {
    accept: { "package.json": '{"dependencies":{"pino":"1"}}' },
    reject: NODE,
  },
  "error-tracking": {
    accept: { "package.json": '{"dependencies":{"@sentry/node":"1"}}' },
    reject: NODE,
  },
  "tracing-metrics": {
    accept: { "package.json": '{"dependencies":{"prom-client":"1"}}' },
    reject: NODE,
  },
  "staged-canary": {
    accept: {
      ...NODE,
      ".github/workflows/d.yml":
        "jobs:\n a:\n  environment: staging\n  steps:\n   - run: deploy\n b:\n  environment: production\n",
    },
    reject: NODE,
  },
};

const ids = (files: Record<string, string>) =>
  scanRepo(io(files)).map((f) => f.id);

describe("environments guidance", () => {
  it("covers all seven checks with all four sections", () => {
    expect(ENV_CHECK_IDS.length).toBe(7);
    for (const id of ENV_CHECK_IDS) {
      const g = ENV_GUIDANCE[id];
      for (const v of [g.why, g.toPass, g.fitToRepo, g.waiver])
        expect(v.trim().length).toBeGreaterThan(20);
      expect(g.waiver).toContain(".shipwright/suppressions.yml");
      expect(g.waiver).toContain(`check: ${id}`);
      expect(g.waiver).toContain("false_positive");
      expect(g.waiver).toContain("accepted_risk");
      expect(g.waiver).toContain("expires");
    }
  });

  for (const id of ENV_CHECK_IDS) {
    it(`${id}: the waiver snippet is a valid suppressions entry once dated`, () => {
      const snippet = ENV_GUIDANCE[id].waiver
        .match(/`(- \{[^`]+\})`/)?.[1]
        ?.replace("date: YYYY-MM-DD", "date: 2026-01-01");
      expect(snippet).toBeDefined();
      const [entry] = parseSuppressions(`suppressions:\n  ${snippet}\n`);
      expect(entry).toMatchObject({
        rule: "environment",
        match: { check: id },
        status: "false_positive",
      });
      const deferred = snippet?.replace(
        "status: false_positive",
        "status: accepted_risk, expires: 2026-04-01",
      );
      expect(
        parseSuppressions(`suppressions:\n  ${deferred}\n`)[0].status,
      ).toBe("accepted_risk");
    });
  }

  for (const id of ENV_CHECK_IDS) {
    it(`${id}: toPass states the criteria and matches the detector`, () => {
      const g = ENV_GUIDANCE[id];
      for (const k of g.criteria) expect(g.toPass).toContain(k);
      expect(ids(CASES[id].accept)).not.toContain(id);
      expect(ids(CASES[id].reject)).toContain(id);
    });
  }

  it("renders all four sections in every doc entry and planned task", () => {
    const bare = scanRepo(io(NODE));
    expect(bare.map((f) => f.id).sort()).toEqual([...ENV_CHECK_IDS].sort());
    const doc = renderEnvironmentsDoc(bare);
    const tasks = planTasks(bare, "org/widgets", [], SystemClock());
    expect(tasks.length).toBe(7);
    for (const id of ENV_CHECK_IDS) {
      for (const line of guidanceDetails(id)) expect(doc).toContain(line);
      const t = tasks.find((x) => x.id.startsWith(`environments-${id}-`));
      expect(t?.description).toContain(renderGuidance(id));
      for (const label of [
        "**Why:**",
        "**To pass:**",
        "**Fit to this repo:**",
        "**Waiver:**",
      ])
        expect(t?.description).toContain(label);
    }
  });

  it("names no specific repo in the guidance", () => {
    const all = JSON.stringify(ENV_GUIDANCE);
    expect(all).not.toContain("app-vitals");
    expect(all).not.toContain("preview-env.ts");
  });
});
