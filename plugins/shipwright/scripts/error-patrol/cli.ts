#!/usr/bin/env bun
/**
 * error-scan helper: `bun cli.ts --repo org/repo --map MAP.json --prior PRIOR.json`
 * prints the recorder result JSON ({outcome, metrics, machineState, findings}).
 * Other subcommands (first positional arg): `detail --issue ID`, `resolve --issue ID`,
 * `services` — print provider getIssueDetail / resolveIssue / listServiceMappingInput JSON.
 * `--serious SERIOUS.json` ({"<issue id>": {kind, reason}}) opens held errors the
 * agent judged serious. `quiet --repo org/repo [--cron ID] [--dry-run]` resolves
 * quiet errors (quiet-close.ts; needs SHIPWRIGHT_TASK_STORE_URL + _TOKEN).
 * `hold --repo org/repo --holds HOLDS.json [--cron ID] [--dry-run]` records open
 * findings this repo's code cannot fix as held (hold.ts; same store env).
 * MAP.json = ProjectRepoMap; PRIOR.json = the `findings` array from
 * `cron-run-recorder.ts prior`. Reads SENTRY_ORG / SENTRY_AUTH_TOKEN (optional SENTRY_BASE_URL) or DD_API_KEY / DD_APP_KEY (optional DD_SITE) from env.
 */
import { readFileSync } from "node:fs";
import { resolveAccountId } from "../account-id.ts";
import { parseHolds, runHold } from "./hold.ts";
import { SKIP_MESSAGE, selectProvider } from "./provider.ts";
import { runQuietClose } from "./quiet-close.ts";
import { parseSerious, RELIABILITY_PREFIX, scanRepo } from "./repo-filter.ts";

export function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

export const SUBCOMMANDS = ["detail", "resolve", "services", "quiet", "hold"];

export interface SubcommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

const STORE_ENV_MESSAGE =
  "SHIPWRIGHT_TASK_STORE_URL and SHIPWRIGHT_TASK_STORE_TOKEN must be set";

export function storeEnv(env: Record<string, string | undefined>) {
  const baseUrl = env.SHIPWRIGHT_TASK_STORE_URL?.trim().replace(/\/$/, "");
  const token = env.SHIPWRIGHT_TASK_STORE_TOKEN?.trim();
  return baseUrl && token ? { baseUrl, token } : null;
}

async function runHoldCommand(
  argv: string[],
  env: Record<string, string | undefined>,
  fetchFn: typeof fetch,
): Promise<SubcommandResult> {
  const fail = (code: number, stderr: string) => ({ code, stdout: "", stderr });
  const repo = arg(argv, "repo");
  const file = arg(argv, "holds");
  if (!repo || !file)
    return fail(
      2,
      "Usage: cli.ts hold --repo org/repo --holds HOLDS.json [--cron ID] [--dry-run]",
    );
  const store = storeEnv(env);
  if (!store) return fail(2, `${STORE_ENV_MESSAGE}; held nothing`);
  try {
    const dryRun = argv.includes("--dry-run");
    const summary = await runHold(
      {
        repo,
        cronId: arg(argv, "cron") ?? "error-patrol",
        holds: parseHolds(JSON.parse(readFileSync(file, "utf8"))),
        dryRun,
      },
      {
        ...store,
        fetchFn,
        accountId: dryRun ? undefined : resolveAccountId({ env }),
      },
    );
    return { code: 0, stdout: JSON.stringify(summary), stderr: "" };
  } catch (e) {
    return fail(1, e instanceof Error ? e.message : String(e));
  }
}

async function runQuiet(
  argv: string[],
  env: Record<string, string | undefined>,
  fetchFn: typeof fetch,
): Promise<SubcommandResult> {
  const fail = (code: number, stderr: string) => ({ code, stdout: "", stderr });
  const repo = arg(argv, "repo");
  if (!repo)
    return fail(
      2,
      "Usage: cli.ts quiet --repo org/repo [--cron ID] [--dry-run]",
    );
  const provider = selectProvider(env, fetchFn);
  if (!provider) return fail(2, SKIP_MESSAGE);
  const store = storeEnv(env);
  if (!store) return fail(2, `${STORE_ENV_MESSAGE}; closed nothing`);
  try {
    const dryRun = argv.includes("--dry-run");
    const summary = await runQuietClose(
      {
        provider,
        repo,
        cronId: arg(argv, "cron") ?? "error-patrol",
        dryRun,
      },
      {
        ...store,
        fetchFn,
        accountId: dryRun ? undefined : resolveAccountId({ env }),
      },
    );
    return { code: 0, stdout: JSON.stringify(summary), stderr: "" };
  } catch (e) {
    return fail(1, e instanceof Error ? e.message : String(e));
  }
}

/** Runs a detail/resolve/services/quiet/hold subcommand; pure aside from the injected fetch. */
export async function runSubcommand(
  argv: string[],
  env: Record<string, string | undefined>,
  fetchFn: typeof fetch = fetch,
): Promise<SubcommandResult> {
  const cmd = argv[2];
  if (cmd === "quiet") return runQuiet(argv, env, fetchFn);
  if (cmd === "hold") return runHoldCommand(argv, env, fetchFn);
  const issue = arg(argv, "issue");
  if (cmd !== "services" && !issue)
    return { code: 2, stdout: "", stderr: `Usage: cli.ts ${cmd} --issue ID` };
  // A reliability finding has no provider issue: resolving it is store-only.
  if (cmd === "resolve" && issue?.startsWith(RELIABILITY_PREFIX))
    return {
      code: 0,
      stdout: JSON.stringify({ resolved: true, issue }),
      stderr: "",
    };
  const provider = selectProvider(env, fetchFn);
  if (!provider) return { code: 2, stdout: "", stderr: SKIP_MESSAGE };
  try {
    if (cmd === "detail" && issue)
      return {
        code: 0,
        stdout: JSON.stringify(await provider.getIssueDetail(issue)),
        stderr: "",
      };
    if (cmd === "resolve" && issue) {
      await provider.resolveIssue(issue);
      return {
        code: 0,
        stdout: JSON.stringify({ resolved: true, issue }),
        stderr: "",
      };
    }
    return {
      code: 0,
      stdout: JSON.stringify(await provider.listServiceMappingInput()),
      stderr: "",
    };
  } catch (e) {
    return {
      code: 1,
      stdout: "",
      stderr: e instanceof Error ? e.message : String(e),
    };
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
  const seriousPath = arg(process.argv, "serious");
  if (!repo || !mapPath) {
    console.error(
      "Usage: cli.ts --repo org/repo --map MAP.json [--prior PRIOR.json] [--serious SERIOUS.json] (needs SENTRY_ORG + SENTRY_AUTH_TOKEN, or DD_API_KEY + DD_APP_KEY)",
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
    serious: seriousPath
      ? parseSerious(JSON.parse(readFileSync(seriousPath, "utf8")))
      : undefined,
  });
  console.log(JSON.stringify(result));
}
