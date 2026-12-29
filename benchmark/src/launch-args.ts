/**
 * How the benchmark launches one review: the reviewer runs as the session's own
 * agent in a hardened headless run. The reasons and the recorded isolation
 * checks are in benchmark/docs/launch-trial.md.
 */

export interface LaunchParams {
  /** Absolute path of the model client. */
  claudePath: string;
  /** PATH handed to the child. */
  searchPath: string;
  /** Model key; goes into the child environment only, never into argv. */
  apiKey: string;
  /** Checkout of the case's head; the run starts here. */
  checkoutDir: string;
  /** Holds the diff, the changed-file list and the guideline bundle. */
  inputsDir: string;
  /** Empty home folder, new for every unit. */
  homeDir: string;
  /** Copy of the reviewer's plugin, without instruction files. */
  pluginDir: string;
  /** Scratch folder of this unit. */
  tmpDir: string;
  /** Subagent type of the reviewer, for example `shipwright:code-reviewer`. */
  reviewer: string;
  model: string;
  /** The review contract's inputs. */
  prompt: string;
  maxBudgetUsd: number;
}

export interface Launch {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
}

/**
 * Builds the command line, environment and working folder of one review. The
 * environment is the whole child environment: spawn with it as is, and do not
 * merge in the caller's.
 */
export function buildLaunch(params: LaunchParams): Launch {
  const argv = [
    params.claudePath,
    "-p",
    params.prompt,
    "--agent",
    params.reviewer,
    "--model",
    params.model,
    "--restricted",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--permission-mode",
    "dontAsk",
    "--tools",
    "Read,Glob,Grep",
    "--plugin-dir",
    params.pluginDir,
    "--add-dir",
    params.inputsDir,
    params.pluginDir,
    "--max-budget-usd",
    String(params.maxBudgetUsd),
    "--output-format",
    "stream-json",
    "--verbose",
  ];
  const env = {
    ANTHROPIC_API_KEY: params.apiKey,
    HOME: params.homeDir,
    CLAUDE_CONFIG_DIR: `${params.homeDir}/.claude`,
    PATH: params.searchPath,
    TMPDIR: params.tmpDir,
    CLAUDE_CODE_TMPDIR: params.tmpDir,
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  return { argv, env, cwd: params.checkoutDir };
}
