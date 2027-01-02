/**
 * Content guard for the `CI` gate job in .github/workflows/ci.yml: the single
 * check branch protection requires. It must need every other job in the file
 * (Helm included) and accept only success or skipped.
 *
 * Lives at the repo root because `bun test` never walks dot-directories.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir);

type Job = {
  name?: string;
  if?: string;
  needs?: string | string[];
  uses?: string;
  steps?: { run?: string }[];
};
type Workflow = { jobs: Record<string, Job> };

const wf = Bun.YAML.parse(
  readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8"),
) as Workflow;
const gateId = Object.keys(wf.jobs).find((k) => wf.jobs[k].name === "CI");

describe("ci.yml CI gate job", () => {
  it("exists, named CI, and runs always()", () => {
    expect(gateId).toBeDefined();
    expect(wf.jobs[gateId as string].if).toBe("always()");
  });

  it("needs every other job in ci.yml", () => {
    const needs = [wf.jobs[gateId as string].needs ?? []].flat();
    const others = Object.keys(wf.jobs).filter((k) => k !== gateId);
    expect([...needs].sort()).toEqual([...others].sort());
  });

  it("includes the Helm jobs via the called helm.yml workflow", () => {
    expect(wf.jobs.helm.uses).toBe("./.github/workflows/helm.yml");
    expect(wf.jobs.helm.if).toContain("always()");
    expect(wf.jobs.helm.if).toContain("needs.changes.result != 'success'");
  });

  it("accepts only success or skipped", () => {
    const run = (wf.jobs[gateId as string].steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    expect(run).toContain('.value.result != "success"');
    expect(run).toContain('.value.result != "skipped"');
    expect(run).toContain("exit 1");
    expect(run).not.toMatch(/"(failure|cancelled)"/);
  });
});

describe("ci.yml cve-gate job", () => {
  const job = wf.jobs["cve-gate"] as Job & { steps: { run?: string }[] };
  const changes = wf.jobs.changes as Job & {
    outputs?: Record<string, string>;
    steps: { run?: string }[];
  };
  const raw = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");

  it("changes job exposes a deps output that fails open to true", () => {
    expect(changes.outputs?.deps).toBe("${{ steps.filter.outputs.deps }}");
    const run = changes.steps.map((s) => s.run ?? "").join("\n");
    expect(run).toMatch(/echo "deps=true"[\s\S]*exit 0/);
    expect(run).toContain("DEPS_PATHS=");
    expect(run).toContain('echo "deps=false"');
  });

  it("runs only on pull requests when deps changed, failing open", () => {
    expect(job.needs).toBe("changes");
    expect(job.if).toContain("always()");
    expect(job.if).toContain("github.event_name == 'pull_request'");
    expect(job.if).toContain("needs.changes.result != 'success'");
    expect(job.if).toContain("needs.changes.outputs.deps == 'true'");
  });

  it("installs locked dependencies before running any bun script", () => {
    const runs = job.steps.map((s) => s.run ?? "");
    const install = runs.findIndex((r) =>
      r.includes("bun install --frozen-lockfile"),
    );
    const firstBunScript = runs.findIndex((r) =>
      r.includes("bun plugins/shipwright/scripts/"),
    );
    expect(install).toBeGreaterThanOrEqual(0);
    expect(firstBunScript).toBeGreaterThan(install);
  });

  it("scans only Dockerfiles that have a new base-image reference", () => {
    const run =
      job.steps.find((s) => (s.run ?? "").includes("cve-gate-dockerfile-refs"))
        ?.run ?? "";
    const extract = run.indexOf("cve-gate-dockerfile-refs.ts");
    const filter = run.indexOf('select(.side == "new") | .file');
    const pull = run.indexOf("jq -r '.[].image' \"$R/refs.json\"");
    expect(extract).toBeGreaterThanOrEqual(0);
    expect(filter).toBeGreaterThan(extract);
    expect(pull).toBeGreaterThan(filter);
  });

  it("is required by the CI gate", () => {
    expect([wf.jobs[gateId as string].needs ?? []].flat()).toContain(
      "cve-gate",
    );
  });

  it("pins scanners like the scheduled scans and retries failures", () => {
    const dep = readFileSync(
      join(ROOT, ".github/workflows/dependency-scan.yml"),
      "utf8",
    );
    const img = readFileSync(
      join(ROOT, ".github/workflows/image-scan.yml"),
      "utf8",
    );
    for (const [src, key] of [
      [dep, "OSV_SCANNER_VERSION"],
      [dep, "OSV_SCANNER_SHA256"],
      [img, "GRYPE_VERSION"],
      [img, "GRYPE_SHA256"],
    ] as const) {
      const re = new RegExp(`${key}: "([^"]+)"`);
      expect(raw.match(re)?.[1]).toBe(src.match(re)?.[1]);
    }
    expect(raw).toContain("for attempt in 1 2 3");
    expect(raw).toContain("not a vulnerability finding");
  });

  it("uses no secrets and pins actions by commit SHA", () => {
    const body = JSON.stringify(job);
    expect(body).not.toContain("secrets.");
    expect(body).not.toContain("vars.");
    for (const m of raw.matchAll(/uses:\s*(\S+@\S+)/g)) {
      expect(m[1]).toMatch(/@[0-9a-f]{40}$/);
    }
  });
});

describe("ci.yml secret-scan job", () => {
  const job = wf.jobs["secret-scan"] as Job & {
    env: Record<string, unknown>;
    steps: {
      name?: string;
      run?: string;
      env?: Record<string, unknown>;
      with?: Record<string, unknown>;
    }[];
  };
  const run = job.steps.map((s) => s.run ?? "").join("\n");

  it("runs ungated on every event (no if, no needs)", () => {
    expect(job).toBeDefined();
    expect(job.if).toBeUndefined();
    expect(job.needs).toBeUndefined();
  });

  it("checks out full history so commit ranges resolve", () => {
    const checkout = job.steps.find((s) => s.with && "fetch-depth" in s.with);
    expect(checkout?.with?.["fetch-depth"]).toBe(0);
  });

  it("wires the scan step env from the right event payload fields", () => {
    // The range tests below supply their own env, so a base/head swap here
    // would still pass them while scanning nothing.
    const step = job.steps.find((s) => s.name === "Scan commit range");
    expect(step?.env).toEqual({
      EVENT_NAME: "${{ github.event_name }}",
      PR_BASE_SHA: "${{ github.event.pull_request.base.sha }}",
      PR_HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
      PUSH_BEFORE_SHA: "${{ github.event.before }}",
      PUSH_SHA: "${{ github.sha }}",
    });
  });

  it("scans the PR range, the first-push commit, and the push range", () => {
    expect(run).toContain('range="${PR_BASE_SHA}..${PR_HEAD_SHA}"');
    expect(run).toContain(
      '"$PUSH_BEFORE_SHA" = "0000000000000000000000000000000000000000"',
    );
    expect(run).toContain('range="-1 ${PUSH_SHA}"');
    expect(run).toContain('range="${PUSH_BEFORE_SHA}..${PUSH_SHA}"');
  });

  describe("selects the right range per event (runs the step's branch logic)", () => {
    // Execute only the range-selection slice of the step: from the `if [` that
    // starts it through the `echo "Scanning range:"` line. The download,
    // checksum, and gitleaks invocation are cut, so this stays hermetic.
    const lines = run.split("\n");
    const start = lines.findIndex((l) => l.trim().startsWith("if ["));
    const end = lines.findIndex((l) => l.includes('echo "Scanning range:'));
    const slice = lines.slice(start, end + 1).join("\n");

    const scanRange = (env: Record<string, string>) => {
      const proc = Bun.spawnSync(["bash", "-c", slice], {
        env: {
          PATH: process.env.PATH ?? "",
          EVENT_NAME: "",
          PR_BASE_SHA: "",
          PR_HEAD_SHA: "",
          PUSH_BEFORE_SHA: "",
          PUSH_SHA: "",
          ...env,
        },
      });
      expect(proc.exitCode).toBe(0);
      return proc.stdout.toString().trim();
    };

    it("finds the selection slice", () => {
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
    });

    it("pull_request scans base..head", () => {
      expect(
        scanRange({
          EVENT_NAME: "pull_request",
          PR_BASE_SHA: "aaa111",
          PR_HEAD_SHA: "bbb222",
          PUSH_BEFORE_SHA: "ccc333",
          PUSH_SHA: "ddd444",
        }),
      ).toBe("Scanning range: aaa111..bbb222");
    });

    it("push scans before..sha, never an empty `..` range", () => {
      const out = scanRange({
        EVENT_NAME: "push",
        PUSH_BEFORE_SHA: "ccc333",
        PUSH_SHA: "ddd444",
      });
      expect(out).toBe("Scanning range: ccc333..ddd444");
      expect(out).not.toBe("Scanning range: ..");
    });

    it("push with an all-zero before sha scans only the pushed commit", () => {
      expect(
        scanRange({
          EVENT_NAME: "push",
          PUSH_BEFORE_SHA: "0000000000000000000000000000000000000000",
          PUSH_SHA: "ddd444",
        }),
      ).toBe("Scanning range: -1 ddd444");
    });

    it("push with an empty before sha scans only the pushed commit", () => {
      expect(scanRange({ EVENT_NAME: "push", PUSH_SHA: "ddd444" })).toBe(
        "Scanning range: -1 ddd444",
      );
    });
  });

  it("passes the range to gitleaks git via --log-opts", () => {
    expect(run).toContain("./gitleaks git");
    expect(run).toContain('--log-opts="$range"');
  });

  it("pins gitleaks 8.30.1 with a sha256 verified before use", () => {
    const { env } = wf as unknown as { env: Record<string, unknown> };
    expect(String(env.GITLEAKS_VERSION)).toBe("8.30.1");
    expect(String(env.GITLEAKS_SHA256)).toMatch(/^[0-9a-f]{64}$/);
    expect(run).toContain("sha256sum -c");
    expect(run.indexOf("sha256sum -c")).toBeLessThan(
      run.indexOf("./gitleaks git"),
    );
  });

  it("does not fall back to a HEAD-only scan", () => {
    expect(run).not.toContain("--no-git");
  });

  it("is required by the CI gate", () => {
    expect([wf.jobs[gateId as string].needs ?? []].flat()).toContain(
      "secret-scan",
    );
  });
});

describe("ci.yml ci job", () => {
  const steps = (wf.jobs.ci as Job & { steps: { name?: string; run?: string }[] })
    .steps;

  it("puts the pinned, verified gitleaks on PATH before the integration tests", () => {
    const names = steps.map((s) => s.name);
    const at = names.indexOf("Install gitleaks");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThan(names.indexOf("Integration tests"));
    const run = steps[at]?.run ?? "";
    expect(run).toContain("${GITLEAKS_VERSION}");
    expect(run).toContain("sha256sum -c");
    expect(run).toContain("GITHUB_PATH");
  });
});
