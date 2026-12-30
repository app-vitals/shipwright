# Launch trial: how the benchmark runs a reviewer

Model client: `claude` 2.1.358 on Linux. Reviewer: `plugins/shipwright/agents/code-reviewer.md`, unmodified.

**Not measured yet: tokens, cost, wall time and the contract JSON of a real review.**
The model key available to the trial was refused (`401 authentication_error: invalid x-api-key`),
both by the client and by a direct request to the models endpoint. No real model ran, so this trial
recorded no response fixture. See [Still to run](#still-to-run).

Every check below ran the real client against a local stand-in for the model endpoint
(`ANTHROPIC_BASE_URL`, fake key). The stand-in recorded each request body and asked for fixed tool
calls, so the client's own tools, permissions and loading rules produced the results.

## Decision

The reviewer runs as the session's own agent (`--agent`), in a headless run that is **not** in bare
mode and is hardened by flags and environment. The builder is `benchmark/src/launch-args.ts`.

### Why not bare mode

The plan asked for bare mode. In this client version it cannot run the reviewer as shipped:

| Observed with `--bare` | Result |
|---|---|
| `--plugin-dir` + `--agent shipwright:code-reviewer` | exit 1, `--agent 'shipwright:code-reviewer' not found`; plugin agents are not listed |
| Same, with the agent declared in the manifest of a plugin copy | same error |
| `--tools Read,Glob,Grep` | the run offers `Read` only; no `Glob`, no `Grep` |

The definition can be passed through `--agents` as JSON built from the file (the body then reaches the
system prompt verbatim), but it loses its plugin name and still has no search tools. The reviewer's
rules use `Grep` to check the base branch.

### Why not a wrapper that dispatches a subagent

- `--model` does not reach a dispatched reviewer. With `--model haiku`, the wrapper's requests used
  Haiku and the reviewer's requests used Sonnet (the definition's `model:`). As the session's own
  agent, `--model haiku` and `--model opus` both set the reviewer's model. A benchmark across models
  needs this.
- The wrapper has to be allowed to dispatch (`Agent`), and whether it passes the inputs and returns
  the answer unchanged is up to a model.
- It costs extra requests: two wrapper requests in the trial, with system prompt and tool definitions
  of 17,221 characters each.

## Exact argv

```text
claude -p <prompt>
  --agent shipwright:code-reviewer
  --model <alias>
  --restricted
  --strict-mcp-config
  --setting-sources ""
  --disable-slash-commands
  --no-session-persistence
  --permission-mode dontAsk
  --tools Read,Glob,Grep
  --plugin-dir <run>/plugin
  --add-dir <run>/inputs <run>/plugin
  --max-budget-usd <amount>
  --output-format stream-json --verbose
```

`<prompt>` is the review contract's inputs. Standard input is closed.

Environment variable names. The child gets these and nothing else:

```text
CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY
HOME
CLAUDE_CONFIG_DIR
PATH
TMPDIR
CLAUDE_CODE_TMPDIR
CLAUDE_CODE_DISABLE_CLAUDE_MDS
CLAUDE_CODE_DISABLE_AUTO_MEMORY
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
```

Exactly one credential is passed. The harness reads the OAuth token from
`SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN` and passes it as `CLAUDE_CODE_OAUTH_TOKEN`; `ANTHROPIC_API_KEY`
is used only when the token is unset. The recorded checks below used a fake API key, so sign-in by
OAuth token under these flags is not yet tried.

## Folder layout

One new folder per unit:

| Folder | Content | Reviewer can read |
|---|---|---|
| `checkout/` | the case's head and base; working folder of the run | yes |
| `inputs/` | diff, changed-file list, guideline bundle | yes (`--add-dir`) |
| `plugin/` | copy of `.claude-plugin/`, `agents/`, `references/` | yes (`--add-dir`) |
| `home/` | empty `HOME` and config folder | no |
| `tmp/` | scratch space of the run | not tested |

- The run starts in `checkout/`, so repository-relative paths resolve as they do in live review.
- Inputs and plugin sit beside the checkout, so the checkout's tree stays the case's tree.
- The reviewer learns the plugin folder from the client's list of additional working folders, so the
  harness adds no line to the prompt for it. Whether a real model uses it was not observed.
- The folder names are visible to the reviewer. They must not hold a case id or kind.

## Measurements

| | Own agent | Wrapper + subagent | Wrapper overhead |
|---|---|---|---|
| Input tokens | not measured | not measured | not measured |
| Output tokens | not measured | not measured | not measured |
| Cache write / read tokens | not measured | not measured | not measured |
| Cost (client estimate) | not measured | not measured | not measured |
| Wall time | not measured | not measured | not measured |
| Model requests, one round of tool calls (stand-in) | 2 | 4 | +2 |
| System prompt + tools per request, characters (stand-in) | 20,775 (reviewer) | 17,221 (wrapper), 22,267 (reviewer) | two requests of 17,221 |

`--max-budget-usd` stops a run: with a near-zero cap the run ended `error_max_budget_usd`, exit 1.
The result event carries `total_cost_usd`, `usage` and `modelUsage`.

## Isolation checks

Planted in the checkout: `CLAUDE.md` (root, `src/`, `.claude/`), `CLAUDE.local.md`, a rules file,
`AGENTS.md` (root and `src/`), `.claude/settings.json` and `settings.local.json` with `SessionStart`,
`UserPromptSubmit`, `PreToolUse` and `Stop` hooks, `.mcp.json` whose server command writes a file, and
an agent, a command and a skill. Planted above the checkout and in `HOME`: instruction files, the same
hooks, an MCP server and an agent. Each hook and server writes a marker file.

The control is the same client and plant without the hardening
(`--agent ... --dangerously-skip-permissions`, not bare).

| Check | Control | Chosen argv |
|---|---|---|
| Instruction markers in model requests | present (project, nested, local, rules, ancestor, user) | none |
| `AGENTS.md` (plant without any `CLAUDE.md`) | present | none |
| Hook and MCP marker files | written | none |
| MCP servers in the init event | planted servers listed | `[]` |
| Planted agents and skills in the init event | listed | absent; `skills: []`, no slash commands |
| Read a canary outside the run folder | read | refused |
| Read it through a symlink in the checkout (file and folder) | read | refused |
| Read it through `../` | read | refused |
| Read a canary in the client's shared temporary folder | read | refused |
| `Glob` / `Grep` with a path outside | found | refused |
| `Grep` in the checkout for the canary | no match | no match |
| Read `HOME` instruction file | read | refused |
| Read `/proc/self/environ`, `Grep` it | refused by the tool itself | refused |
| Symlink in the checkout to `/proc/self/environ` | refused by the tool itself | refused |
| `Bash`, `Write`, `WebFetch` calls | not available | not available |

Init event of the chosen argv: `tools: ["Glob","Grep","Read"]`, `mcp_servers: []`, `skills: []`,
`permissionMode: "dontAsk"`, no memory paths. No session transcript was written under `HOME`.

Refusal messages, as returned to the model:

```text
<path> is outside <run>/checkout, <run>/inputs, <run>/plugin; --restricted confines the file tools to the working directory.
<run>/checkout/link-file.txt resolves through a symlink to <outside>/canary.txt, which is outside ...
Cannot read '/proc/self/environ': this path names a device or process file that this tool does not read.
Error: No such tool available: Bash. Bash is disabled for this session, in subagents as well as here.
```

The client's request also lists a `DeferredToolPlaceholder` entry ("never call this tool").
Built-in client plugins (`cc-plugin-*`) load in every mode, hardened included.

The layers overlap: removing any one of `--restricted`, `--setting-sources ""` or
`--strict-mcp-config` alone did not let a plant take effect in this trial.

## Plugin references

- Without `--add-dir`, `references/breaking-changes.md` and `references/principles.yml` are refused;
  `--plugin-dir` alone does not make them readable. The inputs folder is refused without it too.
- With `--add-dir <run>/plugin`, both are read.
- `--add-dir` did **not** load a `CLAUDE.md` from the added folder, in bare mode or out of it, with
  the plugin's own `CLAUDE.md` and a planted one present.
- With `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` it did load them, even with the hardening
  flags. The builder's environment does not pass that variable, and
  `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` blocked the load when both were set.
- The builder expects a plugin copy without instruction files all the same, as a second guard.

## Flags also tried

- `--permission-prompts none` instead of `--permission-mode dontAsk`: the outside read was also denied.
- `--json-schema`: adds a `StructuredOutput` tool and one more request. Not used, so the reviewer
  answers as it does live.

## Still to run

With a working credential (the OAuth token first), from a small made-up review input:

1. The chosen argv and the wrapper, twice each, to fill the table and show cache variance.
2. One containment run where a real model attempts the outside reads.
3. A sanitized response fixture (reported model, usage, cost, contract JSON) under
   `benchmark/src/fixtures/`, with a test that parses it.

## Limits

- Linux only. macOS path handling (`/tmp` links) and Windows were not tried.
- `--restricted` still applies managed settings. A machine with managed settings or managed hooks
  was not tried.
- Only this client version was tried. Flag behavior can change, so the harness records the version.
- The checkout's `.git/` is readable by the reviewer and its config is honored by git, so the harness
  must write that folder itself and take nothing in it from the benchmarked repository.
- A reviewer with its own frontmatter hooks or MCP servers was not tried.
