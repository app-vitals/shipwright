# Review benchmark

> Register a code reviewer, check that its answers can be read, and run it on a labeled set of cases. The harness lives in `benchmark/` and runs on your own machine. Nothing is posted anywhere.

You need [go-task](https://taskfile.dev), Bun (`task setup` installs the workspaces), `git`, and, for anything that calls a model, the `claude` CLI on `PATH` and one credential: `SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN`, or `ANTHROPIC_API_KEY` when the token is unset (see [configuration.md](./configuration.md#review-benchmark-config)).

## From a fresh clone to a report

With a clone, the tools above and one model credential, this imports both research sets, runs the built-in reviewer and the baseline on one of them, and writes a report. **The pilot, the run and the score call a model and cost money.** The import and the report call none.

```bash
task setup
export ANTHROPIC_API_KEY=...   # or SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN
task benchmark:import -- --source java
task benchmark:import -- --source python
task benchmark:plan -- poc-java --sets-dir benchmark/local/sets --reviewers code-reviewer,baseline --max-units 240
task benchmark:run -- poc-java --sets-dir benchmark/local/sets --reviewers code-reviewer,baseline --pilot
task benchmark:run -- poc-java --sets-dir benchmark/local/sets --reviewers code-reviewer,baseline --max-units 240
task benchmark:score -- {run-id} --sets-dir benchmark/local/sets
task benchmark:report -- {run-id} --private
```

- The pilot prints an estimate of the full run. Read it before starting the run.
- A set of 20 defect and 20 clean cases, two reviewers, one model and three repetitions is 240 units, above the default limit of 100, hence `--max-units`.
- `run` prints the run id first. Use the one of the full run, not of the pilot.
- No reviewer is publishable for now, so a report needs `--private`.
- For the Python set, use `poc-python` in place of `poc-java`.
- A full run takes hours as written. [A faster run](#a-faster-run) cuts that.

Everything is written under the git-ignored `benchmark/local/` and `benchmark/results/`. Nothing prepares files for committing.

## Register a reviewer

A reviewer is a subagent of a Claude Code plugin. The committed `benchmark/reviewers.json` holds the built-in reviewer (`code-reviewer`) and a plain `baseline`. Put your own in `benchmark/reviewers.local.json`, which git ignores and which has the same shape:

```json
{
  "reviewers": [
    {
      "id": "my-reviewer",
      "type": "my-plugin:reviewer",
      "plugin": { "path": "../../my-plugin" }
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `id` | Lowercase letters, digits and single hyphens. Unique across both files. |
| `type` | `plugin:agent`. The plugin part must be the `name` in the plugin's `.claude-plugin/plugin.json`, and `agents/{agent}.md` must exist. |
| `plugin` | Exactly one of `path` (the plugin folder, relative to the reviewers file) or `installed` (`name@marketplace`, looked up in `~/.claude/plugins/installed_plugins.json`). |
| `areas` | Optional list of short tags. |
| `publishable` | Optional, `false` when absent. |

The schema is `benchmark/schemas/reviewers.schema.json`. A wrong entry is reported with its file and field, and stops every command that loads reviewers.

A run loads a copy of the plugin's `.claude-plugin`, `agents` and `references` folders, without `CLAUDE.md`, `CLAUDE.local.md` and `AGENTS.md` files. The reviewer runs as the session's own agent with the `Read`, `Glob` and `Grep` tools only, and no MCP servers or slash commands ([launch trial](../benchmark/docs/launch-trial.md)). The model you name replaces the one in its definition.

## Check a reviewer

```bash
task benchmark:check-reviewer -- my-reviewer [--models sonnet] [--max-budget-usd 2]
```

**This calls a real model and costs money.** It runs the reviewer on the first case of the made-up fixture set and keeps no record. The answer is its fenced `json` block, or the whole text when there is none. It must be an object with:

- `findings`: a list, possibly empty. Each finding has `title`, `file`, `line` (integer or null), `severity` (`critical`, `important` or `suggestion`), `confidence` (0 to 100) and `description`. `title`, `file` and `description` must not be blank.
- `recommendation`: `APPROVE` or `COMMENT`.

These are the fields of the [review contract](../plugins/shipwright/references/methodology-contracts/review.md) a run depends on (`benchmark/schemas/review-output.schema.json`); the others are not checked. Each missing or malformed field is named, for example `findings[0].file: is required`.

An attempt may take 10 minutes. A failed one is retried once, unless it timed out or reached the spend cap; the cap covers both attempts. The output says when only the retry met the contract.

The command exits with the codes below. `task` reports any failure as its own code, 201, unless you call it as `task -x benchmark:check-reviewer`.

| Exit code | Meaning |
|---|---|
| 0 | The answer meets the contract. |
| 1 | It does not, with the fields listed; or the contract was not checked (unknown reviewer, no credential, client failure, timeout), with the reason. |
| 2 | Wrong arguments. |

## Run a set

A set is a folder of labeled cases. Check one, then print the matrix it would run, with no model call:

```bash
task benchmark:validate -- {set-id} [--sets-dir DIR]
task benchmark:plan -- {set-id} [options]
```

Then measure a sample, and run the rest once the price is acceptable. **Both call a model and cost money.**

```bash
task benchmark:run -- {set-id} --pilot [options]
task benchmark:run -- {set-id} [options]
```

A unit is one case, reviewer, model and repetition. `plan` and `run` take the same options:

| Option | Default | Meaning |
|---|---|---|
| `--sets-dir DIR` | `benchmark/sets` | Where the set is read. |
| `--reviewers A,B` | every registered reviewer | Reviewer ids. |
| `--models A,B` | `sonnet` | Model aliases. |
| `--reps N` | `3` | Repetitions. |
| `--max-units N` | `100` | `run` refuses a larger matrix. |
| `--max-budget-usd X` | `2` | Spend cap of one unit, its retry included. |
| `--pilot` | off | One repetition of each reviewer and model on one case, then an estimate for the full matrix. |
| `--results-dir DIR` | `benchmark/results` | Where runs are written. Inside a repository, git must ignore it. |
| `--resume RUN-ID` | | Run the units a run lacks. The set, matrix and reviewer definitions must be unchanged. |
| `--prompt-label TEXT` | | Your own name for the reviewers' version. |

Each run has its own folder, `{results-dir}/{run-id}/`, with `manifest.json` and one JSON record per unit: raw answer, status, tokens, the client's cost estimate and time. A unit whose answer was not valid is recorded as `failed` and is not run again by `--resume`. `run` exits 1 when a unit could not be run.

## Score a run

```bash
task benchmark:score -- {run-id} [--sets-dir DIR] [--results-dir DIR] [--group NAME=A,B]
```

**The judge is a model, so this can call one and cost money.** No reviewer is run. Give the `--sets-dir` and `--results-dir` the run used. Each case with a finding to judge is checked out again, so the case repositories must be reachable.

| Option | Default | Meaning |
|---|---|---|
| `--sets-dir DIR` | `benchmark/sets` | Where the run's set is read. |
| `--results-dir DIR` | `benchmark/results` | Where the run is. |
| `--group NAME=A,B` | none | Add a combined row for these reviewers of the run; may be repeated. |

Every unit of the run must have a record; finish an incomplete run with `--resume` first. Judge decisions are cached by finding and label in `{results-dir}/judge-cache/`, so scoring unchanged records again makes no judge call and needs no credential. After a label fix, score the run again: the scores then carry both the set hash used (`set.hash`) and the one the run had (`set.runHash`).

A new judge call uses the same credential as a run (`SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN`, else `ANTHROPIC_API_KEY`).

The command writes the two files below and the judge cache, and only where git does not track them. A tracked target, or a cache folder holding any tracked file, makes it exit non-zero and write nothing.

- `{run-id}/scores.json`, replaced on each scoring and checked against `benchmark/schemas/scores.schema.json`.
- `{run-id}/judge-check.json`, a sample of up to 20 judge decisions. Set each `verdict` to `agree` or `disagree` and score again to record the agreement rate. The file is never overwritten; move it away to draw a new sample.

### What is scored

A finding matches a label when it names the same file and its line is within 3 lines of the label's range (or it has no line). It is a catch when the judge also confirms the defect. A failed unit catches nothing.

`views` holds the view `all` and, when a reviewer is publishable, the view `publishable`, which is scored from the publishable reviewers' records alone. Each view lists its failed units and the models the judge reported for its own decisions, and has one row per reviewer or group, model, cut line (`all` findings, or `confidence-floor`, at or above 75) and slice (`all`, each label `category`, each `area`, and `claimed-areas` `inside` and `outside` for a reviewer that claims areas).

| Row field | Meaning |
|---|---|
| `catchRate` | Share of defect cases caught: mean, lowest and highest repetition. |
| `pointedRate` | The same for location alone, catches included. |
| `consistency` | Per defect case, in how many repetitions it was caught. |
| `catchesAlone` | Defect cases caught and caught by no other reviewer of the view, at the same model and repetition. |
| `unmatchedFindings` | Findings on defect cases that caught no label, counted and not judged. |
| `clean` | Findings per clean case (over the case repetitions that gave an answer) and the share the judge rates as not a real problem. Only in the `all` slice. |
| `spend` | Tokens, the client's cost estimate and time per run of a case. `complete` is `false` when they are a lower bound. |
| `costPerCatch` | The slice's whole cost divided by its catches, over all repetitions. |
| `perRepetition` | Cost per case and false-alarm share of each repetition, which `compare` judges noise by. |

A group's row is the plain union of its members: a case is caught when any of them caught it, its findings and spend are summed, and duplicate findings are not merged. Areas and `publishable` are read from the reviewers files as they are when scoring.

### A faster run

`run` works through its units one at a time, and each unit fetches its case's commits again. On an imported set, the two steps below shorten a full run at the same cost per unit: in one trial, 240 units took 44 minutes with both, against 174 minutes for a set of the same size with neither. Neither changes what a reviewer sees.

**Mirror the set's repositories.** This copies the commits the set names into local repositories, without their history, and writes the map that sends every fetch to them. It fetches from the network and calls no model. Run it once per set, and again after the set changes.

```bash
task benchmark:mirror -- {set-id} [--sets-dir DIR] [--mirrors-dir DIR]
export SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES="$(cat benchmark/local/mirrors/{set-id}/overrides.json)"
```

| Option | Default | Meaning |
|---|---|---|
| `--sets-dir DIR` | `benchmark/sets` | Where the set is read. |
| `--mirrors-dir DIR` | `benchmark/local/mirrors/{set-id}` | Where the mirrors and `overrides.json` are written. Inside a repository, git must ignore it. |

The command prints the `export` line with the real path. Keep the variable set for `benchmark:score` too, which checks cases out again. A refresh of the same mirrors may run with it set: each mirror is then fetched from its repository URL.

**Unset the variable before `benchmark:import`, and before mirroring another set.** Both read it, and a mirror holds only the commits of its own set. An import then skips bugs as "not in the public repository" and writes a different set, and a mirror of another set can fail to fetch.

```bash
unset SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES
```

Mirrors hold other projects' code: keep them out of git.

**Start one run per reviewer, side by side.** Each is a run of its own, in its own shell:

```bash
task benchmark:run -- {set-id} --reviewers code-reviewer [options]
task benchmark:run -- {set-id} --reviewers baseline [options]
```

Each run has its own id, and is scored and reported by itself, so a `--group` row or a report that holds both reviewers needs one run with both. Your account's rate limits decide how many runs can go at once.

### The fixture set

The one committed set, `fixture`, points at a made-up repository that is built locally. Before running it with `benchmark:run`, build the repository and set the variable the script prints:

```bash
bun benchmark/src/fixture.ts /tmp/parcel-shop
export SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES='{"https://example.com/benchmark/parcel-shop.git":"/tmp/parcel-shop"}'
```

`benchmark:smoke` does this itself: it reviews one fixture case with the built-in reviewer and prints the record. **It calls a model and costs money.**

```bash
task benchmark:smoke -- [--models sonnet] [--max-budget-usd 2] [--results-dir DIR]
```

### Importing a set

`benchmark:import` builds a set from a public research bug set, [Defects4J](https://github.com/rjust/defects4j) (`java`) or [BugsInPy](https://github.com/soarsmu/BugsInPy) (`python`). It fetches from GitHub and calls no model. Imported sets are a proof of concept, since models have probably seen these bugs. They are private: keep them out of git.

```bash
task benchmark:import -- --source java
task benchmark:plan -- poc-java --sets-dir benchmark/local/sets
```

| Option | Default | Meaning |
|---|---|---|
| `--source java\|python` | required | The research set. |
| `--defect N`, `--clean N` | `20` each | Cases to write. |
| `--seed TEXT` | `1` | Seed of the selection rule. |
| `--id SET` | `poc-java` or `poc-python` | Id of the new set; an existing folder is refused. |
| `--sets-dir DIR` | `benchmark/local/sets` | Where sets are read and written. |
| `--exclude-set SET` | | Leave out every bug this set uses; may be repeated. |
| `--source-commit SHA` | pinned in the importer | Commit of the research set to read. |

## Compare runs

Change a reviewer's instructions, run the same set again, score both runs, and read what changed. Neither command below calls a model or writes a file.

```bash
task benchmark:runs -- [--results-dir DIR]
task benchmark:compare -- {run-id} {run-id} [--private] [--results-dir DIR]
```

`runs` lists every run in the results folder with its id, date, set, models and each reviewer's prompt version. It is your own list, so reviewers that are not publishable are in it.

`compare` takes the earlier run first and reads both runs' `scores.json`. For each reviewer and model it shows both prompt versions, the change in catch rate, false-alarm share and cost per case (all returned findings), and the defect cases gained and lost: those caught in more, or fewer, repetitions than before. A change smaller than the spread between one run's own repetitions (highest less lowest, the wider of the two runs) is marked as within run-to-run noise; with one repetition, noise is not judged.

By default only publishable reviewers are shown, from the scores' `publishable` view, and only those publishable in both runs. With none, it exits 1. `--private` shows every reviewer and marks the output "private, not for publication"; do not put that output in a tracked file.

Two runs are compared only when they have the same set at the same hash (as run and as scored), the same cases, the same models by alias and as reported, the same repetition count and the same judge. Otherwise it exits 1 and names what differs.

## Report a run

```bash
task benchmark:report -- {run-id} [--private] [--results-dir DIR] [--out-dir DIR]
```

It reads `{run-id}/scores.json` and writes a Markdown and a JSON file. No model is called. Score the run first, and again if the report says the scores do not meet their schema.

| Option | Default | Meaning |
|---|---|---|
| `--private` | off | Report every reviewer that ran, and the combined rows. Marked "private, not for publication". |
| `--results-dir DIR` | `benchmark/results` | Where the run is. |
| `--out-dir DIR` | the run's folder | Where the report is written. |

| Form | Files | Reviewers |
|---|---|---|
| public (default) | `report.md`, `report.json` | Only those marked `publishable` when the run was scored, worked out as if no other had run. A `--group` with any other member is left out. |
| private | `report-private.md`, `report-private.json` | All. |

When no reviewer is publishable, the default form writes nothing and exits 1, naming `--private`. Neither form is for committing: a file git would track is refused, as is a link in place of a report file, and then neither file is written. Exit code 2 means wrong arguments.

The public form says only whether the judge was checked; the private form also gives the agreement counts. A report says what was run, that costs are client estimates, and, for a `proof-of-concept` set, that the models have probably seen the bugs. A reviewer with fewer than 5 defect cases inside its claimed areas is named as having too few to judge. The summary tables hold the numbers of the JSON's `summary`, rounded to four significant digits; its `rows` are the scores' rows.

## Check the judge

```bash
task benchmark:judge-check
```

**This calls a real model and costs money.** It makes one judge call on the made-up fixture, with a finding that describes a labeled defect, and prints only `pass` or `fail`. It needs the credential above. It is manual: `task ci` never runs it.

## Working on the harness

Neither command calls a model:

```bash
task benchmark:test
task benchmark:typecheck
```
