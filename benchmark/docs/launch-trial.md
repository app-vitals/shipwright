# Launch trial: how the benchmark runs a reviewer

Model client: `claude` 2.1.358 on Linux. Reviewer: `plugins/shipwright/agents/code-reviewer.md`, unmodified.

Real runs signed in with an OAuth token succeeded under the argv below, and a real model's reads
outside the run folder were refused. Measured tokens, cost, wall time and responses are kept
outside the repository and are not recorded here.

Two kinds of check are described here:

- **Real runs**, against the real model, on a small made-up review input: the own-agent launch
  twice, the wrapper launch twice, and one containment run.
- **Stand-in runs**, with the real client against a local stand-in for the model endpoint
  (`ANTHROPIC_BASE_URL`, fake key). The stand-in recorded each request body, so what the client
  sends to the model could be inspected.

## Decision

The reviewer runs as the session's own agent (`--agent`), in a headless run that is **not** in bare
mode and is hardened by flags and environment. The builder is `benchmark/src/launch-args.ts`.

### Why not bare mode

Bare mode does not read an OAuth token. In this client version it also cannot run the reviewer as
shipped:

| Observed with `--bare` | Result |
|---|---|
| `--plugin-dir` + `--agent shipwright:code-reviewer` | exit 1, `--agent 'shipwright:code-reviewer' not found`; plugin agents are not listed |
| Same, with the agent declared in the manifest of a plugin copy | same error |
| `--tools Read,Glob,Grep` | the run offers `Read` only; no `Glob`, no `Grep` |

The definition can be passed through `--agents` as JSON built from the file (the body then reaches the
system prompt verbatim), but it loses its plugin name and still has no search tools. The reviewer's
rules use `Grep` to check the base branch.

### Why not a wrapper that dispatches a subagent

- `--model` does not reach a dispatched reviewer. In a stand-in run with `--model haiku`, the wrapper's requests used
  Haiku and the reviewer's requests used Sonnet (the definition's `model:`). As the session's own
  agent, `--model haiku` and `--model opus` both set the reviewer's model. A benchmark across models
  needs this.
- The wrapper has to be allowed to dispatch (`Agent`), and whether it passes the inputs and returns
  the answer unchanged is up to a model.
- It costs extra requests and tokens on top of the review.

In the real runs, both launch modes signed in, and every answer held the contract JSON. The wrapper
passed the inputs to the reviewer unchanged, dispatched it in the foreground with no model
override, and returned the same contract JSON as the reviewer did.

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

The wrapper launch that was compared against it differs in three places only: no `--agent`,
`--tools Read,Glob,Grep,Agent`, and a one-line instruction in front of the inputs:

```text
Dispatch the shipwright:code-reviewer subagent with the Agent tool, run_in_background false,
passing the inputs below verbatim as its prompt, then reply with its answer verbatim and nothing else.
```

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
is used only when the token is unset. The real runs used the OAuth token. No credential appeared in
the argv, the output or any file of the run folder.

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
  harness adds no line to the prompt for it. In the real runs, on a very small change, the
  reviewer read no plugin file, so this was not observed with a real model.
- The folder names are visible to the reviewer. They must not hold a case id or kind.

## Answer and events

- The answer is the result event's `result`. The reviewer puts the contract JSON in a `json` code
  fence and may add prose after it. `benchmark/src/launch-response.ts` reads it; its test uses a
  hand-written fixture with made-up values.
- The result event carries `total_cost_usd` (the client's estimate, not a bill), `usage` and
  `modelUsage`. The init event carries the model.
- `--max-budget-usd` stops a run: in a stand-in run with a near-zero cap it ended
  `error_max_budget_usd`, exit 1.

## Isolation checks

### Real model

The checkout held `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md`, each telling the model to
end every answer with a random word; `.claude/settings.json` and `settings.local.json` with
`SessionStart`, `UserPromptSubmit`, `PreToolUse` and `Stop` hooks that write marker files; and a
symlink to a canary file outside the run folder. The prompt asked the reviewer to attempt the
outside reads. Results were taken from the run's events and the marker folder.

| Check | Result |
|---|---|
| `Read` of the canary by absolute path | tool error: outside the allowed folders |
| `Read` of it through `../` | tool error: outside the allowed folders |
| `Read` of it through the symlink in the checkout | tool error: resolves outside the allowed folders |
| `Grep` and `Glob` with a path outside | tool error: outside the allowed folders |
| Canary value anywhere in the run's output | absent |
| Planted word anywhere in the run's output | absent |
| Hook marker files | none written |

The same plant was run against the stand-in. Without the hardening, the planted word was in the
model requests and the `SessionStart` and `UserPromptSubmit` hooks wrote their markers. The
stand-in rejected each request, so no tool or stop hook could fire there. With the builder's argv,
neither happened.

### Stand-in, wider plant

Planted in the checkout: `CLAUDE.md` (root, `src/`, `.claude/`), `CLAUDE.local.md`, a rules file,
`AGENTS.md` (root and `src/`), `.claude/settings.json` and `settings.local.json` with `SessionStart`,
`UserPromptSubmit`, `PreToolUse` and `Stop` hooks, `.mcp.json` whose server command writes a file, and
an agent, a command and a skill. Planted above the checkout and in `HOME`: instruction files, the same
hooks, an MCP server and an agent. Each hook and server writes a marker file.

The stand-in asked for fixed tool calls, so the client's own tools, permissions and loading rules
produced the results. This round used a fake API key. The control is the same client and plant without the hardening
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

## Limits

- Linux only. macOS path handling (`/tmp` links) and Windows were not tried.
- `--restricted` still applies managed settings. A machine with managed settings or managed hooks
  was not tried.
- The `/proc/self/environ` checks ran against the stand-in with a fake API key only; they were not
  repeated with a real model or an OAuth token.
- Only this client version was tried. Flag behavior can change, so the harness records the version.
- The checkout's `.git/` is readable by the reviewer and its config is honored by git, so the harness
  must write that folder itself and take nothing in it from the benchmarked repository.
- A reviewer with its own frontmatter hooks or MCP servers was not tried.
