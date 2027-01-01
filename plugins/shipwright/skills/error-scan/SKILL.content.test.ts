import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

let content: string;

beforeAll(() => {
  content = readFileSync(join(import.meta.dir, "SKILL.md"), "utf-8");
});

describe("error-scan SKILL.md — capped final summary (CSM-2.7)", () => {
  it("caps the final summary at 3-5 lines and keeps detail in the store", () => {
    const section =
      content.match(/## Step \d+: Print Summary[\s\S]*?\n---/)?.[0] ?? "";
    expect(section).toContain("3-5 lines");
    expect(section).toContain("ERROR SCAN COMPLETE");
    expect(section).not.toContain("error-report.md");
    expect(section).not.toContain("━");
  });
});

describe("error-scan SKILL.md — per-repo contract (PCR-3.4)", () => {
  it("requires --repo with a usage error", () => {
    expect(content).toContain("--repo org/repo");
    expect(content).toContain("**required**");
    expect(content).toContain("Usage: /error-scan --repo org/repo");
    expect(content).toContain("Error: --repo is required.");
  });

  it("keeps issue tracking in PatrolFinding and the mapping in machineState", () => {
    expect(content).toContain("PatrolFinding");
    expect(content).toContain("projectRepoMap");
    expect(content).toContain("machineState");
  });

  it("filters to this repo and counts unmapped issues without creating tasks", () => {
    expect(content).toContain("metrics.unmapped");
    expect(content).toContain("no finding and no task");
    expect(content).toContain("repo-filter.ts");
  });

  it("no longer writes error-report.md or scans multiple repo checkouts", () => {
    expect(content).not.toContain("error-report.md");
    expect(content).not.toContain('find "$SHIPWRIGHT_REPO_DIR"');
    expect(content).not.toContain("Overwrite `state/error-patrol-ledger.json`");
  });

  it("touches the legacy ledger only in the one-time import", () => {
    const mentions = content
      .split("\n")
      .filter((l) => l.includes("error-patrol-ledger.json"));
    const importSection =
      content.match(/## Step 7: One-Time Legacy Import[\s\S]*?\n---/)?.[0] ??
      "";
    for (const line of mentions) {
      expect(importSection.includes(line) || line.includes("never")).toBe(true);
    }
    expect(content).toContain("--legacy-shape error-patrol-ledger");
  });

  it("writes no finding to a repo path", () => {
    expect(content.replace(/\s+/g, " ")).toContain(
      "nothing is written to any repo path",
    );
  });
});

describe("error-scan SKILL.md — provider-neutral (datadog-observability-2.2)", () => {
  const sentrySection = () =>
    content.match(/## Sentry provider \(default\)[\s\S]*?\n---/)?.[0] ?? "";
  const outside = () => content.replace(sentrySection(), "");

  it("keeps sentry.io and Sentry API paths inside the Sentry provider section", () => {
    expect(sentrySection()).toContain("SENTRY_BASE_URL");
    expect(outside()).not.toContain("sentry.io");
    expect(outside()).not.toContain("/api/0/");
    expect(outside()).not.toContain("curl -sS");
  });

  it("routes provider calls through the provider interface", () => {
    expect(content).toContain("scripts/error-patrol/provider.ts");
    expect(content).toContain("listUnresolvedIssues");
  });
});

describe("error-scan — holds one-time bursts (system-cron-improvements-3.1)", () => {
  const skill = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");

  it("documents the hold, its two skips and the returned error", () => {
    expect(skill).toContain("less than 24 hours apart");
    expect(skill).toContain("10 or more affected users");
    expect(skill).toContain("lost or corrupted data");
    expect(skill).toContain('--serious "$TMP/serious.json"');
    expect(skill).toContain("opened at once");
  });

  it("counts held errors as still reported when closing tasks", () => {
    expect(skill).toContain('.status == "open" or .status == "tracking"');
  });
});

describe("error-scan — keeps held errors held (system-cron-improvements-3.2)", () => {
  const skill = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8").replace(
    /\s+/g,
    " ",
  );

  it("documents the owner and outside holds and their release", () => {
    expect(skill).toContain("Owner and outside holds");
    expect(skill).toContain("stays held");
    expect(skill).toContain("10 or more separate accounts");
    expect(skill).toContain("no account count");
    expect(skill).toContain("`many_accounts`");
    expect(skill).toContain("`moved`");
  });
});

describe("error-scan — files reliability findings (system-cron-improvements-8.3)", () => {
  const skill = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
  const step =
    skill.match(/## Step 4\.6: Reliability Findings[\s\S]*?\n---/)?.[0] ?? "";

  it("runs the reliability script on the result after 4.5 and before 5", () => {
    expect(step).toContain("scripts/reliability/findings.ts");
    expect(step).toContain('--result "$TMP/result.json"');
    expect(step).toContain('--prior "$TMP/prior.json"');
    expect(skill.indexOf("## Step 4.6")).toBeGreaterThan(
      skill.indexOf("## Step 4.5"),
    );
    expect(skill.indexOf("## Step 4.6")).toBeLessThan(
      skill.indexOf("## Step 5:"),
    );
  });

  it("never fails the scan and carries no raw log text", () => {
    const text = step.replace(/\s+/g, " ");
    expect(text).toContain("never fails the scan");
    expect(text).toContain("no log or event message");
    expect(text).toContain("--dry-run");
  });

  it("never lets Step 5.5 close a reliability task", () => {
    expect(skill).toContain('(.fingerprint | startswith("reliability-"))');
  });

  it("counts them in the capped summary", () => {
    const summary =
      skill.match(/## Step 6: Print Summary[\s\S]*?\n---/)?.[0] ?? "";
    expect(summary).toContain("Reliability: {N}");
  });

  it("names the providers, with or without findings", () => {
    const text = step.replace(/\s+/g, " ");
    expect(text).toContain(
      "Name them in the summary as `metrics: {name|none}, events: {name|none}, logs: {name|none}`",
    );
    expect(text).toContain("whether or not there are findings");
    expect(text).toContain("say nothing about providers");
  });

  it("names the providers in the capped summary", () => {
    const summary =
      skill.match(/## Step 6: Print Summary[\s\S]*?\n---/)?.[0] ?? "";
    expect(summary).toContain(
      "Reliability providers: metrics {name|none} · events {name|none} · logs {name|none}",
    );
  });
});
