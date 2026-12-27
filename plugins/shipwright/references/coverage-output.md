# Coverage output contract

How a repository publishes its test coverage so Shipwright can read it. The
reader (`scripts/coverage-summary.ts`) never runs a repo's tests; it only
consumes what CI uploads. Skills reference this file instead of restating it.

## The contract

1. **Artifact name:** CI uploads a workflow artifact named exactly
   `shipwright-coverage`.
2. **Contents:** one or more coverage report files in an accepted format
   (below). The format is detected from file content, not file name, so any
   file name works, except the `shipwright-coverage.json` escape hatch.
3. **Runs on the default branch:** the CI workflow that uploads the artifact
   must run on pushes to the default branch, and every default-branch run must
   run every coverage layer and publish a complete report. The reader only considers
   artifacts produced on the default branch, so a workflow that runs only on
   pull requests reports nothing and the repo shows as not reporting.
4. **Always upload:** upload even when tests fail (`if: always()`). The upload
   step itself only warns when no report exists, but the rising-minimum check
   (below) fails when the report is missing or a layer's job failed.

## Accepted formats

| Format | Typical producer | Detected by |
|--------|------------------|-------------|
| lcov | Bun, Jest, Vitest, Rust (`cargo llvm-cov`), Ruby (simplecov-lcov) | `TN:` / `SF:` records |
| Cobertura XML | Python (coverage.py), .NET (coverlet), PHPUnit | `<coverage>` root element |
| JaCoCo XML | Java / Kotlin (JaCoCo) | `<report>` root element |
| Go coverprofile | `go test -coverprofile` | leading `mode:` line |
| `shipwright-coverage.json` | anything else | the file name |

### JSON escape hatch

When a tool has no supported format, write a file named
`shipwright-coverage.json` into the artifact. Only raw counts are carried,
never percentages, so reports can be summed:

```json
{
  "tool": "my-tool",
  "lines": { "covered": 840, "total": 1000 },
  "branches": { "covered": 120, "total": 200 },
  "functions": { "covered": 90, "total": 100 }
}
```

`lines` is required. `branches`, `functions` and `tool` are optional.
When `branches` is present, the test-readiness Coverage Gate holds it to a
branch target (80% by default); when it is absent, branch coverage is reported
as not measured and does not block the gate.
`covered` and `total` must be integers with `0 <= covered <= total`; a file
that violates this is treated as invalid.

## Example upload step

```yaml
on:
  push:
    branches: [main]   # the default branch
  pull_request:

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # ... install dependencies and run tests with coverage enabled ...
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: shipwright-coverage
          path: coverage/lcov.info
          if-no-files-found: warn
      # then check the rising minimum on the report; fail if it is missing
```

Replace `path` with the report path from the recipe table.

## Per-language recipes

| Language / tool | Native reporter command | Report path |
|-----------------|-------------------------|-------------|
| JS/TS, Bun | `bun test --coverage --coverage-reporter=lcov` | `coverage/lcov.info` |
| JS/TS, Jest | `jest --coverage --coverageReporters=lcov` | `coverage/lcov.info` |
| JS/TS, Vitest | `vitest run --coverage --coverage.reporter=lcov` | `coverage/lcov.info` |
| Python | `coverage run -m pytest && coverage xml` | `coverage.xml` |
| Go | `go test -coverprofile=coverage.out ./...` | `coverage.out` |
| Rust | `cargo llvm-cov --lcov --output-path lcov.info` | `lcov.info` |
| Java / Kotlin | `./gradlew test jacocoTestReport` (or `mvn test jacoco:report`) | `build/reports/jacoco/test/jacocoTestReport.xml` (Maven: `target/site/jacoco/jacoco.xml`) |
| .NET | `dotnet test --collect:"XPlat Code Coverage"` (coverlet, Cobertura output) | `**/TestResults/*/coverage.cobertura.xml` |
| Ruby | `bundle exec rspec` with `simplecov-lcov` configured | `coverage/lcov/<name>.lcov` |
| PHP | `phpunit --coverage-cobertura coverage.xml` | `coverage.xml` |

Report paths vary with tool configuration; check the tool's output directory.
Multiple report files may be uploaded in one artifact. lcov reports are
unioned by `(file, line)`, not summed (see
[All-layer coverage](#all-layer-coverage)).

## All-layer coverage

The artifact must measure **every test layer** the repo runs: unit,
integration and smoke. A figure that covers only the unit layer understates
what the tests exercise, and one that silently drops a layer is not
comparable across commits.

- **Splitting CI must not shrink the measured set.** The default is one
  test job, but moving layers into
  separate jobs is fine (those jobs join the single `CI` check), but each layer's report still has to reach the
  artifact. A job split that uploads only one layer's report is a coverage
  regression.
- **One artifact, many files.** Per-layer lcov files (for example
  `coverage/unit/lcov.info`, `coverage/integration/lcov.info`,
  `coverage/smoke/lcov.info`) may be uploaded together in the single
  `shipwright-coverage` artifact.
- **lcov reports are unioned, not summed.** The reader merges lcov files by
  `(file, line)`: a line is covered if any layer hit it, and a line hit by
  several layers counts once. Summing would double-count lines exercised by
  more than one layer and inflate the total.

### Example: split jobs, one aggregate upload

When CI is split into several jobs, each layer writes lcov into its own directory and uploads it as an
intermediate artifact (any name other than `shipwright-coverage`). A single
aggregate job downloads them all and uploads the one `shipwright-coverage`
artifact.

```yaml
on:
  push:
    branches: [main]   # the default branch
  pull_request:

jobs:
  unit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # ... run unit tests with coverage, writing coverage/unit/lcov.info ...
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: coverage-unit
          path: coverage/unit
          if-no-files-found: warn

  integration:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # ... run integration tests, writing coverage/integration/lcov.info ...
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: coverage-integration
          path: coverage/integration
          if-no-files-found: warn

  smoke:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # ... run smoke tests, writing coverage/smoke/lcov.info ...
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: coverage-smoke
          path: coverage/smoke
          if-no-files-found: warn

  coverage-check:   # `CI` lists this job in `needs`
    needs: [unit, integration, smoke]
    if: always()
    runs-on: ubuntu-latest
    steps:
      - uses: actions/download-artifact@v4
        with:
          pattern: coverage-*
          path: coverage
      - uses: actions/upload-artifact@v4
        with:
          name: shipwright-coverage
          path: coverage/**/lcov.info
          if-no-files-found: warn
      # then merge the lcov files by (file, line), apply .shipwright/coverage.json
      # exclusions, and fail if a report is missing or the line figure is below
      # the rising minimum
```

## Rising minimum check

CI enforces a rising line-coverage minimum (start at current coverage, fail
below it, raised by tasks that add coverage until it reaches 90%) inside the
required `CI` check: in the single test job, or in a `coverage-check` job that
`CI` needs when jobs are split. The check reads the combined all-layer report
(lcov merged by `(file, line)`, same `.shipwright/coverage.json` exclusions as
the published figure).

- Default-branch runs always run every coverage layer and publish a complete report.
- A PR runs every coverage layer, or skips all layers and the check together
  for a change that clearly cannot affect them. Partial coverage is never
  compared with the full minimum.
- A missing or failed report fails the check.

## Path exclusions (`.shipwright/coverage.json`)

Without an exclusion file the reader reports the raw total of the uploaded
report. A repo whose CI gate drops files (generated code, vendored
directories, test helpers) before checking a threshold declares the same
exclusions in `.shipwright/coverage.json` so the reader reports the same
post-exclusion figure as the gate.
`pattern-check` also checks the file against [the JSON Schema](schemas/coverage.schema.json).

```json
{
  "maxExcludedPct": 10,
  "excludePrefixes": [
    { "path": "vendor/", "reason": "third-party code we do not own" }
  ],
  "excludeSubstrings": [
    { "path": "/generated/", "reason": "generated by the schema compiler" }
  ]
}
```

### Starter file for a new repo

A repo that starts publishing coverage creates the file up front, with no
exclusions and a conservative ceiling, and points its CI gate at it instead
of hardcoding an exclusion list in the gate:

```json
{
  "maxExcludedPct": 5,
  "excludePrefixes": [],
  "excludeSubstrings": []
}
```

Add an entry (with a `reason`) only when the gate genuinely needs to drop a
path.

### Semantics

- **Prefix entries** match the lcov `SF:` path with `startsWith`;
  **substring entries** match with `includes`. This is the same matching the
  repo CI gates use.
- Matching files are left out of the line, branch and function counts. The
  result gains an `excluded` block: `{ "lines": <excluded lines>, "pct":
  <excluded lines as a percent of all lines before exclusion> }`. With no
  file, `excluded` is `{ "lines": 0, "pct": 0 }` and nothing else changes.
- Exclusions apply to lcov only. The other formats carry no per-file paths,
  so their totals stay raw and every entry shows up as dead.
- **Per-commit-SHA lookup:** the reader fetches the file at the artifact's
  commit SHA (`gh api repos/{repo}/contents/.shipwright/coverage.json?ref=<sha>`),
  so each historical commit is judged by the exclusions that were in force
  then. A 404 means no exclusions. Any other fetch failure is an error.

### Honesty rules

- **A reason is required.** Every entry needs a non-empty `reason`.
- **Never silently ignored.** Invalid JSON, wrong types, or an entry without
  a reason makes the reader fail with a message naming the entry.
- **`maxExcludedPct` is a ceiling.** If the excluded share of total lines
  exceeds it the reader fails, so exclusions cannot quietly grow.
- **Dead-entry check.** An entry that matches no file in the report is listed
  in the result's `deadEntries` array (for example `excludePrefixes:
  vendor/`). The field is omitted when every entry matched. Dead entries are
  reported, not fatal; remove them.

## Drop guard

The reader compares each artifact with the previous default-branch artifact
(the newest one older than the first selected; it is read only as a baseline,
never recorded). When measured file count (lcov only) or total lines fall by
more than `DROP_THRESHOLD_FILES_PCT` / `DROP_THRESHOLD_LINES_PCT` (10% each,
in `coverage-summary.ts`) in one step, the result carries a `dropWarning`
string. `measuredFiles` is the distinct non-excluded file count. Both fields
are omitted for a first artifact, a stable set, growth, or non-lcov formats
(no per-file data). The warning is a signal in the Coverage Gate only: it does
not change the verdict or the dashboard trend.
