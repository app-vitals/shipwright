#!/usr/bin/env bun
/**
 * error-scan helper: `bun cli.ts --repo org/repo --map MAP.json --prior PRIOR.json`
 * prints the recorder result JSON ({outcome, metrics, machineState, findings}).
 * Other subcommands (first positional arg): `detail --issue ID`, `resolve --issue ID`,
 * `services` — print provider getIssueDetail / resolveIssue / listServiceMappingInput JSON.
 * MAP.json = ProjectRepoMap; PRIOR.json = the `findings` array from
 * `cron-run-recorder.ts prior`. Reads SENTRY_ORG / SENTRY_AUTH_TOKEN (optional SENTRY_BASE_URL) or DD_API_KEY / DD_APP_KEY (optional DD_SITE) from env.
 */
import { readFileSync } from "node:fs";
import { SKIP_MESSAGE, selectProvider } from "./provider.ts";
import { scanRepo } from "./repo-filter.ts";

export function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

export const SUBCOMMANDS = ["detail", "resolve", "services"];

export interface SubcommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a detail/resolve/services subcommand; pure aside from the injected fetch. */
export async function runSubcommand(
  argv: string[],
  env: Record<string, string | undefined>,
  fetchFn: typeof fetch = fetch,
): Promise<SubcommandResult> {
  const cmd = argv[2];
  const issue = arg(argv, "issue");
  if (cmd !== "services" && !issue)
    return { code: 2, stdout: "", stderr: `Usage: cli.ts ${cmd} --issue ID` };
  const provider = selectProvider(env, fetchFn);
  if (!provider) return { code: 2, stdout: "", stderr: SKIP_MESSAGE };
  try {
    if (cmd === "detail" && issue)
      return { code: 0, stdout: JSON.stringify(await provider.getIssueDetail(issue)), stderr: "" };
    if (cmd === "resolve" && issue) {
      await provider.resolveIssue(issue);
      return { code: 0, stdout: JSON.stringify({ resolved: true, issue }), stderr: "" };
    }
    return { code: 0, stdout: JSON.stringify(await provider.listServiceMappingInput()), stderr: "" };
  } catch (e) {
    return { code: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) };
  }
}

if (import.meta.main && SUBCOMMANDS.includes(process.argv[2] ?? "")) {
  const r = await runSubcommand(process.argv, process.env);
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exit(r.code);
} else if (import.meta.main) {
  const repo = arg(process.argv, "repo");
  const mapPath = arg(process.argv, "map");
  const priorPath = arg(process.argv, "prior");
  if (!repo || !mapPath) {
    console.error(
      "Usage: cli.ts --repo org/repo --map MAP.json [--prior PRIOR.json] (needs SENTRY_ORG + SENTRY_AUTH_TOKEN, or DD_API_KEY + DD_APP_KEY)",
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
