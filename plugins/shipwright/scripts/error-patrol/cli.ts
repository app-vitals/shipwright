#!/usr/bin/env bun
/**
 * error-scan helper: `bun cli.ts --repo org/repo --map MAP.json --prior PRIOR.json`
 * prints the recorder result JSON ({outcome, metrics, machineState, findings}).
 * Other subcommands (first positional arg): `detail --issue ID`, `resolve --issue ID`,
 * `services` — print provider getIssueDetail / resolveIssue / listServiceMappingInput JSON.
 * MAP.json = ProjectRepoMap; PRIOR.json = the `findings` array from
 * `cron-run-recorder.ts prior`. Reads SENTRY_ORG / SENTRY_AUTH_TOKEN (and optional SENTRY_BASE_URL) from env.
 */
import { readFileSync } from "node:fs";
import { SKIP_MESSAGE, selectProvider } from "./provider.ts";
import { scanRepo } from "./repo-filter.ts";

export function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

if (import.meta.main && ["detail", "resolve", "services"].includes(process.argv[2] ?? "")) {
  const cmd = process.argv[2];
  const issue = arg(process.argv, "issue");
  if (cmd !== "services" && !issue) {
    console.error(`Usage: cli.ts ${cmd} --issue ID`);
    process.exit(2);
  }
  const provider = selectProvider(process.env);
  if (!provider) {
    console.error(SKIP_MESSAGE);
    process.exit(2);
  }
  try {
    if (cmd === "detail" && issue)
      console.log(JSON.stringify(await provider.getIssueDetail(issue)));
    else if (cmd === "resolve" && issue) {
      await provider.resolveIssue(issue);
      console.log(JSON.stringify({ resolved: true, issue }));
    } else console.log(JSON.stringify(await provider.listServiceMappingInput()));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
} else if (import.meta.main) {
  const repo = arg(process.argv, "repo");
  const mapPath = arg(process.argv, "map");
  const priorPath = arg(process.argv, "prior");
  if (!repo || !mapPath) {
    console.error(
      "Usage: cli.ts --repo org/repo --map MAP.json [--prior PRIOR.json] (needs SENTRY_ORG, SENTRY_AUTH_TOKEN; optional SENTRY_BASE_URL)",
    );
    process.exit(2);
  }
  const provider = selectProvider(process.env);
  if (!provider) {
    console.error(SKIP_MESSAGE);
    process.exit(2);
  }
  const result = await scanRepo(provider, {
    repo,
    projectRepoMap: JSON.parse(readFileSync(mapPath, "utf8")),
    prior: priorPath ? JSON.parse(readFileSync(priorPath, "utf8")) : [],
  });
  console.log(JSON.stringify(result));
}
