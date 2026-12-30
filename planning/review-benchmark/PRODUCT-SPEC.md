<!-- shipwright: session=review-benchmark repos=app-vitals/shipwright spec=0001 -->
# Review benchmark, phase one: a harness that scores any reviewer — Product Specification

**Date**: 2026-12-28
**Session**: review-benchmark
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

The review benchmark is a tool that creates empirical evidence of the success or failure
of a code reviewer. Shipwright reviews every pull request with a set of reviewer
subagents, and today nothing an outsider can check shows that those reviewers catch what
they are supposed to catch. The maintainer will use the benchmark to evaluate, and later
tune, Shipwright's own reviewers, and anyone can bring their own reviewer and have
Shipwright run it.

Phase one, this spec, proves the harness works on data that is already labeled: a set
of known bugs from public repositories (plus clean changes), a harness that runs any
reviewer on the set and scores it, and a first report comparing the maintainer's five
reviewers with a baseline on two models. The benchmark and the baseline live in the
Shipwright repository. For now nothing the benchmark produces is published: the sets
built from research bug sets, every run record, score and report stay private, outside
the repository. The first use is only to validate that the harness works. It runs locally on a person's own machine. Phase
one only measures. It changes no reviewer, prompt, threshold or review step. Phase two,
labeling pull requests the models have not seen, is described at the end and is not
built here.

## Problem Statement

The maintainer wants to show, with numbers other people can reproduce, that the reviewers
catch what they are supposed to catch, so that other teams have a reason to use them.

What exists today cannot show that:

- Shipwright records, per reviewer, how many findings it returned, how many survived
  verification and how many were posted. That says how much each reviewer talks. It does
  not say what each reviewer missed, because nothing records the defects that were there
  to be found.
- Those records come from the maintainer's own repositories. An outsider cannot rerun
  them, and some of the repositories are private.
- There is no way to run a reviewer on a change without posting a review, so a reviewer
  cannot be tried against history, against another reviewer or on another model.
- There is no fixed set of changes to compare on, so two reviewers, or one reviewer on
  two models, are never judged on the same work.

A second problem sits under the first. The well-known research bug sets are old and
public, so current models have very likely seen both the bugs and their fixes. A catch on
those sets may be recall of training data and not review skill. That is acceptable for
phase one, whose job is to make sure the harness works. Evidence that convinces has to
come from pull requests that are not part of the model, and labeling those is phase two.

## Users & Context

- **Maintainer** deciding which reviewers and which models are worth running, and wanting
  proof to show others. Reads the report and approves what a run may spend.
- **Outside team evaluating Shipwright.** Clones the repository, runs the benchmark with
  its own model key, imports the sets locally, and sees how any
  reviewer it runs compares with the baseline. Does not need a deployed Shipwright stack.
- **Reviewer author** (the maintainer's team or anyone else) with their own reviewer
  subagent. Registers it, checks it meets the review contract, and sees how it scores
  against the built-in reviewer and the baseline on the same cases.

---

## Features

### Feature 1: Case and set format

**Priority**: High
**Description**: One file format for a labeled set, so that sets from different sources
(research bug sets now, pull requests labeled in phase two later) run through the same
harness and a report can say exactly which set it was scored on.

**User Stories**:
- As an outside team, I want the set to be plain files I can read, so that I can check
  what "should have been found" means for any case.
- As a maintainer, I want every label to carry where it came from, so that a disputed
  case can be traced to the fix that proves it.

**Requirements**:
- A set is a directory `{sets-dir}/{set-id}/` holding `set.json` (id, version,
  description, purpose `proof-of-concept` or `evidence`, sources and their licenses) and
  one JSON file per case. Only the made-up fixture set is committed, under
  `benchmark/sets/`; imported sets are written to a git-ignored or outside directory.
- A case records: id, public repository URL, head, base, kind (`defect` or
  `clean`), the date of the commit the head is built from, a title and description for
  the change, origin
  (source set and its bug id), and provenance (how the case was derived and by what
  tool version). An optional `split` field (`open` by default, or `holdout`) is carried
  for later use.
- A head or a base is one of: a commit; a commit with these paths taken from another
  commit; or a commit with a published patch applied, forward or in reverse. A published
  patch is recorded as a link (public repository URL, pinned commit, file path), never as
  its contents. The harness builds a derived head or base at run time.
- A `defect` case has one or more labels. A label records: file, line range in the head,
  a one-to-three sentence description of the defect, category (the review
  contract's category list), areas (free tags such as `logic`, `security`, `tests`,
  `deploy`, `contract`), and evidence (the fixing commit and, when there is one, the
  issue it closed).
- A `clean` case has no labels and records why it is believed clean.
- A case's title and description are what a reviewer is shown as the pull request's
  title and description, so they must not give the answer away. They never come from
  the fix: not from the fixing commit or its message, an issue it closed, or a source
  set's own bug description. Within one set, defect and clean cases get their title and
  description the same way and in the same form, and neither says or hints which kind
  the case is. The fix's wording belongs only in a label's description and evidence,
  which no reviewer is shown.
- `set.json` names how its cases' titles and descriptions were produced. Phase one
  knows one value, `generated`: the title is built from the paths of the files the
  change touches and nothing else, and the description is empty (Feature 2).
- A case's id and file name do not encode its kind.
- A set stores pointers and labels only. It never contains source code copied from the
  benchmarked repositories; the harness fetches code at run time.
- `set.json` carries a content hash over all case files. A set whose files do not match
  its hash is refused.
- A JSON Schema for set and case files ships with the benchmark, and a validate command
  reports every violation with the file and field.

**Acceptance Criteria**:
- [ ] `task benchmark:validate -- {set-id}` exits 0 on the shipped fixture set and prints the case counts by kind and split
- [ ] A defect case with no label, a label whose line range is empty, a clean case with a label, or a case missing its base or head each fail validation with a message naming the file and field
- [ ] Changing one byte of a case file without updating the set hash makes validate and run both refuse the set
- [ ] The schema rejects a case file that contains a field holding file contents or a diff
- [ ] A head or base given as a commit plus a patch link passes validation; a patch link with no pinned commit or no path fails with a message naming the file and field
- [ ] In a set marked `generated`, a case with a non-empty description, a title that is not in the generated form, or an id that contains its kind fails validation with a message naming the file and field
- [ ] A fixture set of at least two defect cases and one clean case, built from a small public test repository, lives under `benchmark/sets/fixture/` and is used by the tests of every later feature

**Technical Considerations**: The repository already keeps JSON Schemas for config files
under `plugins/shipwright/references/schemas/` with a shared validator
(`plugins/shipwright/scripts/config-schemas.ts`); follow that shape, but keep benchmark
schemas inside the benchmark workspace so the plugin package does not grow. The label
category list must stay the same list as the review contract's `category` field
(`plugins/shipwright/references/methodology-contracts/review.md`); add a content test
that fails when the two drift.

**Source Map**:
- `app-vitals/shipwright`: `package.json` — add the `benchmark` workspace
- `app-vitals/shipwright`: `Taskfile.yml` — add `benchmark:*` entries
- `app-vitals/shipwright`: `plugins/shipwright/references/methodology-contracts/review.md` — read only; the category list is checked against it
- `app-vitals/shipwright`: `plugins/shipwright/scripts/config-schemas.ts` — pattern to follow

**Testing Strategy**: Layer: unit — schema validation and hashing are pure.

---

### Feature 2: Proof-of-concept set from pre-labeled research bug sets

**Priority**: High
**Description**: A first labeled set built mechanically from two public research bug
sets, one Java and one Python, used only to make sure the harness works. Its results are
marked as a proof of concept in every report, because the models have probably seen
these bugs.

**User Stories**:
- As a maintainer, I want a labeled set without labeling anything by hand, so that the
  harness can be built and tried now.
- As a reader of a report, I want to be told plainly when a set is likely in the models'
  training data, so that I do not mistake its numbers for proof.

**Requirements**:
- An import command reads the bug metadata of each research set (project, repository,
  buggy revision, fixed revision, published patch) and writes cases in the Feature 1
  format. It reads metadata and patches only; it does not need the research sets' own
  build tooling and never builds or runs the benchmarked projects.
- A defect case presents the fix in reverse: the head is the buggy version and the base
  is the version with the fix, so the change under review is "the fix's source change,
  undone". Which buggy version depends on the source:
  - Java set: the set's own buggy version, which is the fixed commit with its published
    minimized patch applied. The base is the fixed commit.
  - Python set: the head is the real buggy commit, and the base is that commit with the
    set's published patch applied.
  The label is the place in the head that the fix changed, described from the fix's
  commit message or the source set's own bug description. That text stays in the label,
  which no reviewer is shown. Where a source publishes a minimized fix, that is the fix
  used.
- A clean case presents a fix forward and is the exact mirror of a defect case, with
  base and head swapped:
  - Java set: the base is the fixed commit with its published patch applied, and the head
    is the fixed commit.
  - Python set: the base is the real buggy commit, and the head is that commit with the
    set's published patch applied.
  Defect and clean cases therefore both change only what the published patch changes,
  which is source files and no tests, so the shape of the diff does not say which kind a
  case is. Clean cases use different bugs from the defect cases.
- The importer generates every case's title and description itself, in one neutral form
  that is the same for defect and clean cases: the title is built from the paths of the
  files the change touches and nothing else (for example `Change {path}`, or
  `Change {path} and {n} more files`), and the description is empty. Nothing from the
  fix commit, its message, an issue it closed or the source set's bug description
  reaches a title or description, so a reviewer cannot infer from them whether a case
  holds a known bug. Case ids are neutral in the same way (source, project and a
  number).
- The import needs no person to label or confirm a case. It checks each case
  mechanically (the derived change is not empty, applies cleanly, and every label lies
  inside it) and lists every bug it skips with the reason.
- Projects whose history is not available in a public git repository are skipped and
  listed.
- Which bugs become cases is chosen by a stated, repeatable rule (for example an even
  spread across projects by a fixed seed), not by hand.
- The set's `purpose` is `proof-of-concept`, and `set.json` names both sources with
  their licenses and citations.
- The import is repeatable: the same source versions and options produce the same cases
  in the same order.
- An option leaves out every bug already used by a named set, so a later set holds only
  unused bugs.

**Acceptance Criteria**:
- [ ] `task benchmark:import -- --source {name}` against a recorded copy of each source's metadata writes cases that pass Feature 1 validation
- [ ] For a defect case built from the fixture repository, the diff the harness produces equals the fix's source change reversed; the checkout's tree equals the buggy commit's tree when the head is a commit, and the fixed commit's tree with the patch applied when the head is built from a patch
- [ ] A bug whose fix changes no source file, or whose fix or published patch does not apply cleanly, appears in the skip list with that reason and produces no case
- [ ] Every label's line range lies inside a changed region of its case's diff (checked for every imported case)
- [ ] No bug is used for both a defect case and a clean case
- [ ] Every imported case's diff changes only the files its published patch names, and no test file, for defect and clean cases alike (checked for every imported case)
- [ ] No imported case's title or description contains text from its fix commit's message or from the source's bug description (checked for every imported case against the recorded metadata)
- [ ] A defect case and a clean case whose changes touch the same files get the same title and the same empty description, and no case's id, title or description contains its kind
- [ ] Running the import twice on the same recorded metadata produces byte-identical case files
- [ ] An import told to leave out an existing set produces no case for any bug that set uses
- [ ] The locally imported proof-of-concept sets contain cases from both languages and both kinds
- [ ] No case, label, pointer or patch link from a research bug set is in a tracked file, and the import's default output directory is git-ignored (content test)
- [ ] `task benchmark:import` with a `--sets-dir` inside the repository that git does not ignore exits non-zero and writes nothing
- [ ] Every report scored on this set carries the line that the set is a proof of concept and probably in the models' training data

**Technical Considerations**: Per its README, the Java set (version 3.0.1 at the time of
writing) lists 854 active bugs across 17 projects, each with the commit hashes of a
buggy and a fixed revision and a fix that its maintainers minimized; it is MIT licensed.
The Python set's paper describes 493 bugs from 17 projects; its license was not visible
on its repository page. It is used for private scoring only and is not redistributed. Presenting
a fix in reverse is cheap and exact, but it is not how bugs arrive in real review: the
correct code is visible as the "before" side of the change, which probably flatters
reviewers. That is acceptable for testing the harness and is one more reason these
numbers are not evidence. The Java set's minimized patches are made against the fixed
commit: in a sample of 22 bugs from one project, the patch applied to the real buggy
commit for only 10, while the failures checked all applied to the fixed commit. That is
why Java cases are built from the fixed commit. Finding the real change that introduced each bug is labeling
work and belongs to phase two. Live review's input builder diffs against a base branch;
a derived head or base has to be materialized as a local commit for it. The tests must use
recorded metadata fixtures; CI makes no network calls.

**Source Map**:
- `app-vitals/shipwright`: `scripts/command-runner.ts` — pattern for a pure command builder with an injected exec (git calls)
- `app-vitals/shipwright`: `docs/testing.md` — isolation rules the importer's tests must follow

**Testing Strategy**: Layer: integration — reads recorded source metadata and drives git
through an injected runner.

---

### Feature 3: Harness that runs a reviewer on a set without posting

**Priority**: High
**Description**: A runner that takes a set, a list of reviewers, a list of models and a
repetition count, runs every combination, and stores each reviewer's raw answer with
its cost. Nothing is posted anywhere and no task store is needed.

**User Stories**:
- As an outside team, I want to run the benchmark from a clone with only a model key, so
  that I can produce the same table from the same sets.
- As a maintainer, I want to see what a run will cost before it starts, so that I can
  approve the spend.

**Requirements**:
- `benchmark:plan` prints the run matrix (cases, reviewers, models, repetitions, total
  units) and exits without calling a model. `benchmark:run` refuses to start a matrix
  above a unit limit unless the limit is raised explicitly.
- A pilot option runs a small sample of the matrix and prints measured tokens, cost and
  time per unit, so the full run can be priced from measurement.
- For each case the harness prepares a checkout of the head with no other history, then
  builds the same reviewer inputs the live review builds (diff against the base,
  changed-file list, bundled project guideline files) and passes the case's title and
  description, and nothing else from the case file, as the pull request metadata.
- A reviewer is never given the answer or a hint of it. The case's kind, labels, origin,
  provenance and id are not passed to it and appear in no path, folder name, branch
  name or commit message it can read. The harness writes the head and the base into the
  checkout as new commits with one fixed message and the trees unchanged, so the fix's
  own commit message is not in the checkout's history either.
- Each unit (case, reviewer, model, repetition) is one separate headless model run in
  which the reviewer's own definition runs unmodified with the review contract's inputs.
  The harness adds no review guidance of its own. Optional contract inputs that have no
  meaning here (acceptance criteria, prior findings, sibling repositories, pattern lens)
  are omitted; policy thresholds are passed at the contract's defaults.
- Isolation: the reviewer has no web or network tools; the run does not load hooks,
  settings, MCP servers or commands from the benchmarked repository; the reviewer has
  read-only tools; the harness never builds, installs or executes code from a
  benchmarked repository.
- Every review runs fresh, whoever starts the benchmark and from wherever: its own
  headless run in a clean temporary folder, with no memory, no instruction or memory
  files of the person running it, no session history and nothing from an earlier unit
  or an earlier run. The reviewer sees the change under review and its own definition,
  nothing else. The benchmarked repository's own guideline files reach it only as the
  contract's bundled input, as data.
- Every run has its own id and its results are kept: a later run never overwrites or
  deletes an earlier one.
- Each record carries the reviewer's prompt version: a content hash of the reviewer's
  definition as it was loaded for that unit (and, when the operator gives one, a
  label). Two runs of the same reviewer id with different instructions are therefore
  told apart without the operator doing anything.
- A model is named by alias. The harness records the exact model the run reported.
- Each unit writes one record: set id and hash, case id, reviewer id, model alias and
  reported model, repetition, the raw response, parse status, token counts, cost as
  reported by the run, wall time, tool versions (harness, plugin, model client) and any
  error.
- A response that is not valid contract output is retried once, as the live review does;
  a second failure is recorded as a failed unit and counted in the report, never dropped.
- A run is resumable: finished units are skipped on restart, and two runs can never
  write the same unit twice.
- Results are written under a directory the caller names (default git-ignored).
- The model credential is `SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN` when set (an OAuth token,
  for example from `claude setup-token`, handed to the run as `CLAUDE_CODE_OAUTH_TOKEN`),
  else `ANTHROPIC_API_KEY`. The run gets exactly one of the two, only in its environment,
  never in its command line, logs or records. No separate spend-capped key is required;
  a run on the token counts against the same account as other work.

**Acceptance Criteria**:
- [ ] `task benchmark:plan` on the fixture set with 2 reviewers, 2 models and 3 repetitions prints 12 units per case and makes no model call
- [ ] `benchmark:run` on a matrix above the unit limit exits non-zero before any model call, naming the limit and the flag that raises it
- [ ] With a recorded model double, a run over the fixture set writes one record per unit, each carrying the set hash, reported model, token counts and cost
- [ ] Killing a run midway and starting it again finishes only the missing units; the final record count equals the matrix size
- [ ] A double that returns malformed output twice yields a record with status `failed`, and the report's failed-unit count includes it
- [ ] The prepared checkout for a case holds the head and its base only, with no other commits or remote refs (test asserts on the fixture repository)
- [ ] Both commits in a prepared checkout carry the harness's one fixed message, for a defect case and for a clean case alike, and their trees equal the case's head and base (test asserts on the fixture repository)
- [ ] The inputs, command line and environment built for a unit contain none of the case's kind, labels, origin, provenance or id, and the pull request metadata is the case's title and description only (unit test on a defect case and a clean case)
- [ ] The command line built for a unit disables web tools and does not load project hooks, settings or MCP servers from the checkout (unit test on the built argv)
- [ ] The command line built for a unit starts in a new temporary folder and loads no user-level instructions, memory files or earlier session (unit test on the built argv and environment)
- [ ] Editing one character of a reviewer's definition changes the prompt version on the next run's records; an unchanged definition keeps it
- [ ] A second run with the same options writes under a new run id and leaves every file of the first run byte-identical
- [ ] `task benchmark:smoke` runs one fixture case with the built-in reviewer against a real model and prints its record; it is documented as manual and is not part of `task ci`

**Technical Considerations**: `plugins/shipwright/scripts/build-review-inputs.ts` already
writes the diff, file list and guideline bundle from a worktree and a base; reuse its
pure builder so the benchmark and the live review cannot drift. The review contract
(`references/methodology-contracts/review.md`) is the only interface a reviewer sees.
The model client's headless mode returns a JSON result with a total cost and a
per-model breakdown and can be given a plugin directory, an agent definition and an
output schema; per its documentation, a headless run that is not in bare mode loads the
working directory's hooks and MCP servers without a trust prompt, so the runner must
start runs so that nothing from the benchmarked checkout is loaded. Live review
dispatches each reviewer as a subagent inside the review run, where it gets its own
context and the contract's inputs; the benchmark gives each review a whole fresh
headless run instead, so that nothing from the operator's own setup can reach it. Bare
headless mode is not used: it does not read an OAuth token, and in the launch trial it
could not load a plugin's agent. The run is hardened by flags and environment instead. Whether a reviewer runs as the session's own agent or is dispatched by a
one-line wrapper is for the plan session to settle by trial; the requirement is that
the reviewer definition is used as shipped and the wrapper's tokens are small and
reported. Costs reported by the client
are estimates and the report must say so. Live review resolves a reviewer's model in
`references/review/step7-dispatch.md`; the benchmark overrides it with the run's model.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/scripts/build-review-inputs.ts` — reuse `buildReviewInputs`
- `app-vitals/shipwright`: `plugins/shipwright/references/methodology-contracts/review.md` — the input and output shape
- `app-vitals/shipwright`: `plugins/shipwright/references/review/step7-dispatch.md` — retry rule to mirror
- `app-vitals/shipwright`: `plugins/shipwright/agents/code-reviewer.md` — the built-in reviewer, run as shipped
- `app-vitals/shipwright`: `scripts/command-runner.ts` — injected exec pattern
- `app-vitals/shipwright`: `.gitignore` — default results directory stays ignored
- `app-vitals/shipwright`: `docs/configuration.md` — any new `SHIPWRIGHT_BENCHMARK_*` variable must be documented (config-docs check)

**Testing Strategy**: Layer: integration — drives git and the model client through
injected doubles; the argv builders and record writer are unit tested.

---

### Feature 4: Bring your own reviewer

**Priority**: High
**Description**: Any subagent that meets the review contract can be benchmarked beside
the built-in reviewer, with no change to Shipwright's code.

**User Stories**:
- As a reviewer author, I want to add my reviewer with a few lines of config, so that I
  can see how it scores on the same cases.
- As a maintainer, I want a plain baseline in every run, so that a reviewer's score has
  something to be compared with.

**Requirements**:
- A reviewers file lists each reviewer: id, subagent type, where its plugin is loaded
  from (a local path or an installed plugin), the areas it claims (optional), and
  whether its results may be published (off unless set).
- `benchmark:check-reviewer` runs one fixture case through a reviewer and reports
  whether the answer meets the review contract, naming each missing or malformed field.
- The benchmark ships a plain baseline reviewer: a short, generic "review this change
  for defects" definition that returns the contract's output shape and uses none of
  Shipwright's review rules. It lives with the benchmark, not in the plugin.
- The built-in reviewer and the baseline are pre-registered. No committed entry is marked
  publishable, for now. Reviewers that live in a private plugin are added by the operator
  in a local, uncommitted reviewers file; the committed file never names a private plugin.
- A guide explains how to register a reviewer, check it and run it.

**Acceptance Criteria**:
- [ ] Adding a reviewer entry that points at a local plugin directory makes it appear in `benchmark:plan` without any code change
- [ ] `benchmark:check-reviewer` passes for the built-in reviewer and the baseline against a recorded response, and fails with the field name for a response missing `findings` or carrying a finding without `file`
- [ ] A reviewers entry naming a subagent type that does not load fails `benchmark:plan` with that reviewer's id, before any unit runs
- [ ] The committed reviewers file contains only the built-in reviewer and the baseline, and neither is marked publishable (content test)
- [ ] `docs/review-benchmark.md` exists, is linked from the Reference list in `CLAUDE.md` and from `docs/extending.md`, and its commands match the Taskfile entries (content test)

**Technical Considerations**: Live review already accepts any subagent type through the
per-agent review setting and the `--reviewers` flag, with the same contract; the
benchmark's reviewer entry should use the same `type` spelling so a reviewer that works
in one works in the other. The contract's finding fields the scorer depends on are
`file`, `line`, `title`, `description`, `severity` and `confidence`.

**Source Map**:
- `app-vitals/shipwright`: `docs/extending.md` — add a pointer to the benchmark guide
- `app-vitals/shipwright`: `CLAUDE.md` — Reference entry for the new doc
- `app-vitals/shipwright`: `plugins/shipwright/skills/review/SKILL.md` — read only; `--reviewers` grammar to match

**Testing Strategy**: Layer: unit — config parsing and contract checking are pure;
content tests for the doc and the committed reviewers file.

---

### Feature 5: Matching and scoring

**Priority**: High
**Description**: Turns raw reviewer answers into scores: which known defects each
reviewer caught, how much it said on clean changes, and what it cost.

**User Stories**:
- As a maintainer, I want to know for each reviewer what it caught that nothing else
  caught, so that I can see which reviewers earn their place.
- As a reader, I want the scoring rule to be simple enough to check by hand on one case.

**Requirements**:
- A finding matches a label when it names the same file and its line is within a fixed
  window of the label's range (or it has no line and names the same file), and a judge
  confirms that the finding describes the labeled defect. Location alone is reported
  separately as "pointed at the right place".
- The judge is one fixed model run that sees the label, the finding and the relevant
  diff, and does not see which reviewer or model produced the finding. Its prompt,
  model and version are stored with the scores.
- A sample of judge decisions is written out for a person to check. The check file
  records agree or disagree per decision, and the report prints the agreement rate and
  sample size. With no check file the report says the judge is unchecked.
- Per reviewer and model, over all repetitions, the scorer reports:
  - catch rate: share of defect cases caught, as the mean across repetitions, with the
    lowest and highest repetition;
  - consistency: for each case, in how many of the repetitions it was caught;
  - catches alone: defect cases this reviewer caught and no other reviewer in the run
    caught (same model, same repetition index);
  - findings per clean case, and the share of findings on clean cases that the judge
    rates as not a real problem (false alarms);
  - unmatched findings on defect cases, counted and not judged right or wrong;
  - tokens, cost and time per case, and cost per catch.
- Every score is also broken down by label category and by area, and for a reviewer
  that claims areas, by "inside its areas" and "outside".
- Two cut lines are reported: all returned findings, and findings at or above the
  default confidence floor that live review applies.
- A combined row reports the union of a named group of reviewers (any of them caught
  it), so the five together can be compared with the baseline in the private report.
- Scores can be computed over publishable reviewers only: in that view, "catches alone"
  and the combined row are worked out as if no other reviewer had run.
- Failed units count against the reviewer (no catch) and are listed.
- Scoring is a separate step that reads run records, so a run can be re-scored after a
  label fix without calling a reviewer again. Judge decisions are cached by finding and
  label hash.

**Acceptance Criteria**:
- [ ] On a fixture of recorded answers, a finding 2 lines from a label that the judge double confirms counts as a catch; the same finding with a judge "no" counts only as "pointed at the right place"
- [ ] A finding in another file never counts as a catch, whatever the judge says
- [ ] With 3 repetitions where a case is caught in 2, the case's consistency reads 2 of 3 and the catch rate is the mean of the three repetitions
- [ ] "Catches alone" for a reviewer equals a hand count on the fixture where two reviewers overlap on one case and differ on another
- [ ] A failed unit lowers the reviewer's catch rate and appears in the failed list
- [ ] The judge prompt built for a finding contains no reviewer id, subagent type or model name (unit test)
- [ ] Re-scoring unchanged records with a warm cache makes no judge call
- [ ] The scores file validates against a schema and repeats the set id, set hash and judge identity

**Technical Considerations**: Live review merges duplicate findings across reviewers by
"same file, lines within 3, similar title" (`references/review/multi-reviewer.md`); use
the same 3-line window as the default location window so the two notions of "same
place" agree. That merge and the finding verifier are performed by the review run
itself and are not reproduced here in phase one. Clean cases are "no later fix found",
not "proven correct", so a finding on a clean case is only a false alarm when judged so;
the raw count is reported beside it. The severity-to-confidence mapping and the default
floor are in the review contract.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/references/review/multi-reviewer.md` — duplicate window to match
- `app-vitals/shipwright`: `plugins/shipwright/references/methodology-contracts/review.md` — confidence floor and finding fields

**Testing Strategy**: Layer: unit — matching and aggregation are pure over recorded
answers and a judge double.

---

### Feature 6: The report

**Priority**: High
**Description**: One readable report per scored run, in two forms: a public report that
covers only reviewers marked publishable, and a private report for the operator's own
use that covers every reviewer that ran. For now no reviewer is publishable and nothing
is published. The first report is produced in the private form only, on the
proof-of-concept sets, on the two models the maintainer named, and stays local.

**User Stories**:
- As a maintainer, I want one table that shows catches, false alarms and cost per
  reviewer and model for all my reviewers, so that I can see who earns their cost.
- As a maintainer, I want every result kept out of the repository and unpublished for
  now, while I only validate that the harness works.
- As a reader of a report, I want every number to lead back to the cases and
  answers behind it, so that I can check it.

**Requirements**:
- `benchmark:report` writes a Markdown report and a JSON file from a scores file.
- By default it writes the public report: only reviewers marked publishable appear, in
  any table, row, total or count. "Catches alone" and any combined row are computed
  among those reviewers only. Nothing in the public report reveals that other reviewers
  ran, how many, or how they scored. When no reviewer is publishable, as for now, it
  writes nothing and exits non-zero with a message that names the private option.
- With an explicit option it writes the private report: every reviewer that ran,
  including a combined row for a named group. The private report is marked "private,
  not for publication" at the top, is written only under a git-ignored directory or one
  outside the repository, and is refused for any path inside the repository that git does
  not ignore.
- Run records and scores are written only under a git-ignored directory or one outside
  the repository, whatever the reviewer. There is no command that prepares files for
  committing.
- Either report opens with what was run: set id, version, hash and purpose; the
  reviewers it covers; models by alias and as reported; repetitions; dates; tool
  versions; judge identity and whether it was checked; failed units.
- A summary table has one row per reviewer and model: catch rate (mean and range),
  catches alone, findings per clean case, false-alarm share, cost per case, cost per
  catch.
- A per-category and per-area table follows, then a per-case table (which reviewers
  caught it, in how many repetitions).
- A set whose purpose is `proof-of-concept` puts a fixed caution at the top of the
  report.
- The report states that costs are client estimates.
- A run and a report each cover one set. The first report is one private report per
  proof-of-concept set, produced by running the harness on that set with
  the built-in reviewer, the four area reviewers from the maintainer's private companion
  plugin and the baseline, on the
  aliases for the newest two model tiers the maintainer named, with three repetitions.
  Only the private form is produced. Each covers all six and stays on the machine that ran
  it, with its run records and scores. Nothing from it is committed. Running it needs a
  person to approve the spend and to supply the private plugin locally.

**Acceptance Criteria**:
- [ ] `task benchmark:report` on fixture scores with a publishable reviewer writes a Markdown file whose summary table has one row per publishable reviewer and model
- [ ] `task benchmark:report` without the private option, on scores with no publishable reviewer, exits non-zero, names the private option and writes nothing
- [ ] On fixture scores that include a reviewer not marked publishable, the public report and its JSON file contain no row, id, count or number from that reviewer, and "catches alone" for a publishable reviewer equals the value computed with the other reviewer's records removed
- [ ] The private report on the same scores lists every reviewer and the combined row, and starts with the "private, not for publication" line
- [ ] Writing a private report, run records or scores to a path inside the repository that git does not ignore exits non-zero and writes nothing
- [ ] Each number in a summary table equals the value in the matching JSON file for the same reviewer and model (test compares both outputs)
- [ ] A set with purpose `proof-of-concept` produces the caution line; a set with purpose `evidence` does not
- [ ] A first private report exists for each proof-of-concept set, produced from stored run records; each lists six reviewers and two models and is in no tracked file

**Technical Considerations**: Keep the report a file, not a dashboard panel: the metrics
service reads the task store, and the benchmark must run without one. The public view
has to be computed from the publishable reviewers' records alone, not by hiding rows of
the full table, because "catches alone" and totals would otherwise leak how the other
reviewers did. "Publishable" is a per-reviewer setting, so widening what is public later
(for example the built-in code reviewer) is a config change, not a code change. The
four area reviewers stay silent by design when a change does not touch their area, and
the research sets are mostly logic bugs in libraries, so the private report is expected
to show those reviewers with few cases inside their areas; the per-area breakdown is
what keeps that from reading as failure. Publishing the public report on the project
site or in the README is a separate decision and not part of this feature.

**Testing Strategy**: Layer: unit — rendering is pure over a scores file.

---

### Feature 7: Rerun and compare

**Priority**: High
**Description**: The loop a reviewer author works in: run a reviewer, change its
instructions, run the exact same test again, and see the difference in results.

**User Stories**:
- As a reviewer author, I want to tweak my reviewer's instructions and rerun the same
  cases on the same models, so that I can see whether the change helped.
- As a reviewer author, I want my first run kept when I rerun, so that run one can be
  compared with run two.

**Requirements**:
- `benchmark:compare` takes two runs and reports, per reviewer and model: the change in
  catch rate, false-alarm share and cost, and the cases gained and the cases lost.
- Two runs are comparable only when they used the same set at the same hash, the same
  models as reported, the same repetition count and the same judge. Otherwise compare
  refuses and names what differs.
- The comparison shows each side's reviewer prompt version, so it is plain which
  instructions produced which numbers.
- A difference smaller than the spread between a run's own repetitions is marked as
  within run-to-run noise.
- Listing runs shows, for each, its id, date, set, models and each reviewer's prompt
  version.
- The comparison follows the same publishing rule as the report: reviewers not marked
  publishable appear only in the private form.

**Acceptance Criteria**:
- [ ] On two recorded fixture runs that differ only in one reviewer's prompt version, `task benchmark:compare` prints that reviewer's change in catch rate and lists the one case gained and the one case lost
- [ ] Comparing runs with different set hashes, models, repetition counts or judges exits non-zero and names the difference
- [ ] The comparison output shows both prompt versions
- [ ] A catch-rate difference inside the repetitions' own range is labelled as within noise
- [ ] `task benchmark:runs` lists both fixture runs with their ids and prompt versions

**Technical Considerations**: Everything compare needs is already on the run records
(Feature 3) and the scores (Feature 5); it adds no model call. The prompt version must
hash what the reviewer was actually given, including any files its definition pulls in
from its plugin, or a change in a referenced file would go unnoticed.

**Testing Strategy**: Layer: unit — comparison is pure over stored records and scores.

---

## Technical Constraints

- Measurement only. No change to any reviewer definition, review skill, threshold,
  required-steps table, loop phase or task-store record.
- The benchmark runs locally on a person's own machine, such as a laptop, from a clone
  with a model key. The only real cost is model calls. It must not need the task store,
  admin service, metrics service or a deployed agent.
- New code lives in one new Bun workspace, `benchmark/`, run through `task benchmark:*`.
  The plugin package gains no benchmark code in phase one.
- The harness never builds, installs or executes code from a benchmarked repository and
  never loads that repository's hooks, settings, commands or MCP servers.
- Reviewer runs have no web or network tools, and a checkout holds only the case's head
  and base.
- `task ci` makes no model call and no network call. Tests use recorded fixtures and
  injected doubles; no `mock.module()` and no global overrides. Test files follow the
  suffix-per-layer naming.
- `task ci` passes, including the aggregate coverage gate, the banned-strings scan and
  the config-docs check.
- The repository is public. No private plugin names, client names, internal identifiers
  or figures from private repositories in code, fixtures, sets, docs or reports. The
  committed reviewers file names public reviewers only. For now no result of any
  reviewer, the baseline included, and no data or pointers from a research bug set
  appear in a committed or published file, a pull request included. A pull request
  states that a manual check passed or failed, not its record.
  Real responses and measured token, cost and time figures, the launch trial's included,
  stay private; committed test fixtures are made up.
- BugsInPy has no license file. It is approved for private scoring only; its data is
  not republished or redistributed.
- Sets contain pointers and labels, not third-party source code. Each source's license
  and citation is recorded in the set.
- Environment variables follow `SHIPWRIGHT_BENCHMARK_<THING>` and are documented.
- Every reported number must be reproducible from stored run records plus the set at
  its recorded hash.

## Scope

**In Scope**:
- The case and set format, with validation.
- A proof-of-concept set imported mechanically from two public, pre-labeled research
  bug sets.
- A harness that runs any contract-meeting reviewer on a set, on chosen models, several
  times, without posting, and records answers and cost.
- A plain baseline reviewer and a way to register and check your own reviewer.
- Matching, scoring and a report; the first private report on the proof-of-concept sets.
- Keeping every run and comparing two of them, so a reviewer author can change
  instructions, rerun the same test and see the difference.

**Out of Scope**:
- Everything under "Phase two" below: asking which languages and models to benchmark at
  each run, finding well-known projects per language, knowing each model's cutoff date,
  the sample-size preview, and labeling pull requests that are not part of the model.
- Changing the maintainer's own reviewers, prompts or thresholds, or dropping or adding
  one, on the strength of results. The harness supports the tune-and-compare loop; this
  spec tunes nothing.
- Reproducing live review's merge, finding verifier, findings cap and posted-review
  format. Phase one scores each reviewer's own answer and the plain union.
- Reviewers that are not subagents meeting the review contract (for example another
  vendor's hosted review product). A command adapter for those can follow.
- Publishing results on the project site, the README or the public proof dashboard, and
  submitting to any outside leaderboard.
- A plugin command that wraps the benchmark for use inside an agent session.
- Running the benchmark on a schedule, or storing results in the task store.
- Replaying the maintainer's own past pull requests through the reviewers.

## Phase two (later; not built by this spec, no tasks to be planned from it)

Recorded here so phase one is built with it in view. These are the maintainer's points;
nothing beyond them is specified yet.

- **Labeling is the hard part.** The second phase has to get labeling right, and that
  will be the hardest part. Phase one uses pre-labeled pull requests, which is good for
  testing; to make the benchmark useful, part of it has to be labeling pull requests
  that are not part of the model.
- **The run, in order, as the maintainer described it:**
  1. A person working with Claude starts the Shipwright review benchmark.
  2. It asks which languages to benchmark against. The person may already have an
     opinion (the example given: Java, TypeScript and Python).
  3. For each language it finds a handful of popular, well-known open source projects
     and comes back with the list. This is a new query at every run, not a fixed list.
  4. It has to know, for every model under test, that model's cutoff date, so that only
     pull requests after it are used.
  5. It labels those pull requests.
- **Evaluating and tuning the maintainer's own reviewers.** Using the results to make
  the reviewers better, or to decide to use different ones, comes after measuring.
- **Decided: three to five well-known projects per language.** Ultimately there just
  need to be enough.
- **Model choice.** The tool does not offer every version of a model family. It offers
  only a few: per family, the most recent model and the one before it. A user can run
  an older model on purpose, for example because the newest one has only just come out,
  or because it is not the model they are allowed to use; that still tests the model in
  general.
- **A sample-size preview before a run.** For the chosen languages and models, the tool
  comes back with a list saying, per model, how many usable pull requests there are
  after that model's cutoff (a newer model leaves fewer than an older one), before
  anything is spent.
- **Proposal, not decided: warn when the sample is too small.** The preview would say so
  when a model's count is too low to tell much, and suggest more projects or an older
  model.
- **Open choice, not decided: comparing models.** When several models are compared, use
  only pull requests after the latest cutoff among them.
- **Open choice, not decided: old enough to have been fixed.** A pull request must also
  be old enough for fixes to it to have landed.
- **Decided: a model may write the labels it is later graded against.** The maintainer
  raised the concern that the model creating the labels may also be the model under
  review, and accepted it: it cannot be fixed, so it is not designed around. Labeling
  comes mostly from git history.

## Priorities & Sequence

Feature 1 first; everything reads the format. Feature 3 (harness) and Feature 4
(reviewers) next, built against the fixture set, so the harness works before any real
set exists. Feature 2 (the proof-of-concept import) can be built in parallel with them.
Feature 5 (scoring) then Feature 6's report renderer follow the harness, and Feature 7
(compare) follows scoring. The first report (end of Feature 6) needs Features 1 to 6
and waits on a person approving the run's cost.

Human steps, kept to the minimum: giving the building agent an OAuth token its commands can
read, for the launch trial and smoke runs (Feature 3), approving the spend for the first report run
and supplying the private reviewers locally (Feature 6).

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1. Case and set format | unit | schema validation and hashing are pure |
| 2. Proof-of-concept set import | integration | recorded source metadata, git through an injected runner |
| 3. Harness | integration + unit | git and model client through doubles; argv builders and record writer are pure |
| 4. Bring your own reviewer | unit + content | config and contract checks are pure; doc and committed file checked by content tests |
| 5. Matching and scoring | unit | pure over recorded answers and a judge double |
| 6. Report | unit | rendering is pure over a scores file |
| 7. Rerun and compare | unit | pure over stored records and scores |

## Resolved Decisions

Decided by the maintainer:

- **Name**: the review benchmark.
- **Purpose**: a tool that creates empirical evidence of the success or failure of a
  reviewer; first used to evaluate, and later to tune, the maintainer's own reviewers,
  with proof strong enough to show other people.
- **Public repositories**: cases come from well-known public repositories, not the
  maintainer's own. — Rationale: outsiders must be able to rerun it.
- **Phase one uses pre-labeled data, only to make sure the harness works.** The research
  bug sets are a proof of concept, not the evidence. — Rationale: the models have
  probably seen them.
- **Phase two is labeling**, and everything listed under "Phase two" above, including
  three to five well-known projects per language.
- **Models labeling for models**: accepted and not designed around; labeling comes
  mostly from git history. — Rationale: it cannot be fixed.
- **Phase one output**: a labeled set with clean cases, a harness that runs and scores
  any reviewer, and a first report of the five reviewers against a baseline with
  catches, false alarms and cost.
- **Models**: the same reviewers on the same cases on the newest two model tiers the
  maintainer named, in phase one. — Rationale: to see whether the cheaper model is
  enough.
- **Home**: the public Shipwright repository, as a feature where a team can bring its
  own reviewer and have Shipwright run it.
- **Baseline**: one plain generic reviewer shipped with the benchmark, so the five have
  something to beat. — Rationale: it runs on the same models through the same harness,
  so the comparison isolates what Shipwright's review rules add. A competitor's product
  as a second baseline would need the command adapter that is out of scope here.
- **Repetitions**: three runs per reviewer, model and case. — Rationale: results vary
  from run to run, and three evens that out. The harness takes any number.
- **Proof-of-concept set size**: about 40 defect cases and 20 clean, split across Java
  and Python. — Rationale: phase one is just proving the harness; this is enough for
  that and not enough for public claims.
- **How a pre-labeled bug becomes a case**: the fix presented in reverse, built
  mechanically, so nobody labels anything by hand; fixes presented forward are the
  clean cases. — Rationale: it fits phase one's job, which is only to make sure the
  harness works. Caveat kept: a reversed fix is easier to spot than a real pull request, so
  scores on the proof of concept will probably look better than they should.
- **Java cases use the set's own buggy version**: the fixed commit with its published
  patch, not the real buggy commit. — Rationale: the patch often does not apply to the
  real buggy commit, and skipping those bugs would lose about half of them.
- **Clean cases mirror known-bug cases**: both are built from one commit and the
  published patch and differ only in direction. — Rationale: a real fix commit also
  changes tests, so a reviewer could tell a clean case from a known-bug one by its diff.
- **No hidden slice in phase one**: the `split` field stays unused. When tuning starts,
  unused bugs are imported as a fresh set that nobody has tuned against. — Rationale:
  phase one tunes nothing, and a slice of a set this small would tell little.
- **Case titles and descriptions**: they never come from the fix commit, and known-bug
  and clean cases use the same neutral form. — Rationale: raised in review of this spec
  and accepted; otherwise a reviewer could infer the answer from the title instead of
  finding the bug.
- **Catch check (judge)**: a model compares each finding with the known bug and says
  match or not, blind to which reviewer and model produced it; a person then checks a
  sample of those calls by hand and the agreement rate is printed. — Rationale:
  location alone over-credits a reviewer that points at the right line for the wrong
  reason.
- **What is public, for now**: the benchmark code, the baseline and the made-up fixtures.
  No result and no research-set data or pointers are published; sets and results stay
  private. — Rationale: the maintainer's choice, while the aim is only to validate that
  the harness works.
- **Rerun and compare**: anyone can run a reviewer locally, get the results, tweak the
  reviewer's instructions, run the exact same test again and see the difference. Every
  run's results are kept and identified by the reviewer's prompt version.
- **Fresh and isolated reviews**: each review runs as its own fresh headless run with no
  memory and no context from the person's setup or from earlier runs, whoever starts
  the benchmark. — Rationale: a different prompt over the same cases must not be
  helped or hurt by what an earlier run or the operator's memory holds.

Proposed defaults, accepted as written at planning time and open to revisiting.

- **The neutral form of a title and description**: a title built from the changed file
  paths and an empty description, with the head and base written into the checkout
  under one fixed commit message. — Rationale: it needs no wording from anyone, is the
  same for every case, and can be checked mechanically. A set labeled in phase two may
  name another way of producing them, under the same rule.
- **Tracing fixes back through history**: not in phase one. — Rationale: it is the
  labeling method phase two has to settle.
- **Unique catches**: reported as "catches alone" per reviewer. — Rationale: it answers
  which reviewers add something the others do not.
- **Area reviewers on logic-bug sets** (private report only): scored on every case and
  broken down by area. — Rationale: reviewers that each cover one narrow area have few
  cases inside their areas in the research sets, which are mostly logic bugs in
  libraries. Phase one can show that those reviewers stay quiet where they should; it
  cannot show what they catch.
- **Complexity accepted: clean is not proven clean**: false alarms on clean cases are
  judged, and the raw count is shown beside the judged share.
- **Complexity accepted: cost of the full matrix**: the harness prices a pilot before a
  full run and refuses large matrices without an explicit limit. — Rationale: cases
  times six reviewers times two models times repetitions is thousands of model runs.
- **Outside benchmarks**: not used in phase one. — Rationale: an open benchmark for
  review agents with a public leaderboard was announced in October 2026; its
  announcement does not address training cutoff, and it scores a review product as a
  whole, not each reviewer inside it. Scoring against it, or importing its public set as
  a third proof-of-concept source, can be a follow-up.

External blockers: none. The Python set has no license file, so it is used for private
scoring only.

## Success Criteria

- From a fresh clone and a model key, an outside team can import the sets locally, run
  the built-in reviewer and the baseline on them, and get a report in the same shape as
  the maintainer's.
- A reviewer author can register a contract-meeting subagent, check it and see it in the
  same table, without changing Shipwright's code.
- The first report exists, with catch rate, catches alone, false alarms and cost per
  reviewer and model over two models and three runs, and every number traceable to
  stored records and the set's hash. It is private, with all five reviewers and the
  baseline.
- The report says plainly what it cannot show: that the proof-of-concept set is probably
  in training data, and where a reviewer had too few cases in its area to judge.
- A reviewer author can change a reviewer's instructions, rerun the same cases on the
  same models, and read the difference between the two runs, with the first run still
  on disk.
- A set labeled later, in phase two, can be scored by the same harness with no change to
  the case format.
- No reviewer, prompt, threshold or review step changed.
