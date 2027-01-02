# Leak Patrol

> Detective control for secrets that reach an agent's Claude Code transcripts, plus the rotation flow and guidance on keeping keys away from the agent in the first place.

## Why it exists

Agents run Claude Code with every configured env var in scope. If the model reads a secret (for example by running `env` or echoing a config file), the value lands in the session transcript under `~/.claude/projects` and travels to the model provider. The leak patrol finds those cases after the fact so a human can rotate the key.

## What the patrol detects

The `leak-patrol` agent cron (`0 2 * * *`, seeded disabled by the coding specialty defaults) runs `/shipwright:leak-scan --cron leak-patrol` **on the agent itself**, because the real env values and the transcripts live there. It is an agent-level cron on each coding agent's Cron Jobs card, not a per-repo system cron, so enabling it scans that agent once.

- **Secret set:** the agent's env vars that `GET /agents/{id}/envs` flags in `secretKeys`, secrets-store secrets delivered into its env (`exposedSecretKeys`, whatever their name; platforms without the field add none), credential-named variables and model sign-in values, read from `process.env` (a sign-in value missing there is read from parent processes). The exact name and value rules are in the [leak-scan skill](../plugins/shipwright/skills/leak-scan/SKILL.md). Short or low-entropy values are skipped, as is the credential broker's placeholder (`broker-managed` or `broker-managed:<org>`). The run logs the names it covers, never the values.
- **Match:** the complete value, in raw, base64 and URL-encoded forms, plus two cases for output that no longer holds it: see [Cut-off and named keys](#cut-off-and-named-keys).
- **Gitleaks sweep:** the patrol also runs a secret scanner over a temporary folder of links to the transcripts changed since the window start (every transcript without one), so unchanged files are not read; one that cannot be read ends the run. It keeps findings in the same since window, per line: a finding counts only if its transcript line's `timestamp` is newer than the window start, so re-scanning an appended session file does not re-report old hits (see **Window**). The scanner is described under [Which scanner runs](#which-scanner-runs). This catches credentials that are not configured env vars. The report is read from stdout without `--redact`, so the matched values are held in memory to check, group and mask them. They are never written to disk, logged, sent or tried against a provider. Matches that are not leaked keys are dropped first (see [Dropped matches](#dropped-matches)). `generic-api-key`, `generic-password` and `generic-credential-uri` matches are not filed, because those rules match most transcripts; the run summary still counts them. Every other rule, and every exact match of the agent's own credential values, is filed. See [Gitleaks rule tasks](#gitleaks-rule-tasks). Without a usable scanner the patrol logs why, such as `betterleaks not found on PATH; gitleaks not found on PATH; skipping the gitleaks sweep`; if the scan fails it logs `gitleaks sweep failed; env-var scan continues`. Either way the env-var scan runs and files as usual. `rotate-leaked-key` does not apply to these tasks, so revoke the credential at its provider.
- **Window:** only transcript lines newer than the `startedAt` of the `leak-patrol` cron's last completed, non-skipped run (from `GET /agents/{id}/crons/{cronId}/runs`, cron resolved by the `--cron` value, matching its id or name, via `GET /agents/{id}/crons`). The first run scans everything, as does a run whose `--cron` matches no cron (it logs a warning), and a failed run does not advance the window. A line without a `timestamp` takes the next timestamped line's, else the previous one's, so it is reported once; a match in a file with no timestamps at all is kept. A line added to a session after its last timestamped line is missed until a later timestamped line follows it.
- **Output:** one HITL task per leaked env var (`hitl: true`, `source: leak-scan`, `repo: null`, `assignee` = the agent; agent tokens only see repo-less tasks assigned to them), carrying `metadata.leakPatrol = { agentId, envVar, firstSeen, lastSeen, sessionCount, sessions[], locationCount, locations[], sources[], fingerprints[] }` (`sessions` and `locations` hold the 20 most recent). The title and description name the agent (name from `GET /agents/{id}`, or the id alone if that fails; the platform currently refuses an agent token there with 403, so tasks carry the id), and the description gives the env var, where it appeared, its last 4 characters and the number of places. An env var with an open leak task gets no second one; see [Earlier tasks and judged keys](#earlier-tasks-and-judged-keys).
- **No secret values anywhere:** task text, logs and errors never hold a full value. A value of 16 characters or more shows its last 4; a shorter one shows none. For a compound value such as `user:password`, only the password counts towards the 16. When the secret cannot be told apart from the text around it (connection strings with `;`, query strings, JSON, several words), nothing is shown. A private key that cannot be told apart is shown no characters either, but is still remembered (see [Private key matches](#private-key-matches)). A matched gitleaks value found in text a task quotes (paths, session ids, stored keys, agent name) is replaced with `[***]`; values under 5 characters are not looked for. Each task is then checked again: if it still holds a matched value outside the patrol's own wording, all quoted text in that task is replaced and it is still filed, so a matched ordinary word cannot stop a filing. The patrol refuses to post anything when a payload contains a searched value, a reportable piece of one or an encoding of it. A value found next to a name is cut out of quoted text like a gitleaks match.

Run `/shipwright:leak-scan --dry-run` to scan and print without filing.

## Evidence and verdict

Every task filed or updated carries the lines of the [patrol task standard](../plugins/shipwright/references/patrol-task-standard.md) (`Verdict:`, `Evidence:`, `Risk:`, `Recommendation:`) with `acceptanceCriteria`, `complexity` and `model`, so it can be decided without searching transcripts. No transcript text is copied: each fact is picked from a fixed list, is a name the scan already knows or is a number. The only text taken from a line is a host name. A rule task states the facts per key; an env-var task states them for its variable. They are also stored as `facts` in `metadata.leakPatrol` (env-var task) or on each of `keys[]` (rule task): `{ programs[], names[], destinations[], length?, look?, missing?, inUse }`. Each list holds at most 3 entries.

| Fact | Values |
|---|---|
| Program that held or printed it | `curl`, `wget`, `git`, `gh`, `kubectl`, `docker`, `psql`, `env or printenv`, `file read`, `other` |
| Name | A credential name the scan knows, or one of the headers `Authorization`, `Proxy-Authorization`, `X-API-Key`, `X-Auth-Token`, `PRIVATE-TOKEN`, `api-key`, `apikey`, `Cookie`, written as listed |
| Destination | `this machine`, `inside the cluster` (private addresses, single-label names, `.local`, `.internal`, `.svc`, `.lan`), a public host name, `public host`, or `none seen` |
| Shape | Length, `plain words` or `random-looking` when it is one of them, and the characters missing from a cut-off piece |
| Still in use | `yes`, `no` or `not known` |

- **Host names** come from URLs in the command behind the line, or on the value's own line, without user info, port, path or query. `public host` replaces one that holds any 8 characters of a matched value (all of a shorter one), as written or encoded, in any case, with dots and hyphens or without. It also replaces addresses, names over 80 characters and names with a label that looks like a token.
- **Still in use:** `yes` when the agent's settings hold the value. `no` when its variable holds something else. `not known` when that variable holds the broker placeholder or cannot be read, and, for a value seen beside no variable, when any credential does. It is as of the last run that found the key.
- **Verdict:** `real debt` for a match with one of the agent's own values; `false alarm` for any other value that is plain words; otherwise `real debt` with an `Open question:` line. A rule task is a false alarm only when every key it has held is one.
- **Held elsewhere:** when the value found beside a variable is not that variable's current value but other settings hold it, the recommendation and the Human steps name those settings. `rotate-leaked-key` does not apply to such a task, because it would replace the variable that did not leak.
- **Held nowhere:** when its variable holds another value and no setting holds the found one, the title, recommendation, Human steps and criteria ask only to check and revoke the found value. The variable is not replaced and `rotate-leaked-key` does not apply.
- **Cannot tell:** when the broker holds the variable or its value cannot be read, they ask to revoke the found value, check that the variable still works and replace it only if it stopped working. `rotate-leaked-key` does not apply, because it could write over the broker placeholder.
- **False alarm:** the title says `Check possible leak`, and the steps ask to check one place and cancel the task, or to revoke the value if it is a credential after all.
- **Partial keys:** the recommendation says whether guessing the rest is practical, which it is for 4 missing characters or fewer. For a compound value it counts only the secret part, and says so when that part was found complete; `missing` still counts the whole value.
- **Older tasks** get the lines and criteria at their next update. Keys on them that are not found again read `facts not recorded`.

## Triage order

`/shipwright:system-cron-triage` takes leak items whose stored `facts` say the agent still uses a key (`inUse: yes`) first, then those where that is `not known` and the verdict is real debt, then every other waiting item, oldest first within each group. `list` gives the reason in `early`. A task with missing or unreadable evidence keeps its place by age. The skill decides a leak item from the evidence in its task, and goes onto the agent only when the task has none, when the person asks, or to check keys the task does not list.

## Cut-off and named keys

Output that is cut (`cut -c1-80`, a truncated table) does not hold the complete value. Both cases below go to the same env-var task as a complete match.

| Case | Reported when |
|---|---|
| Cut-off piece | A contiguous piece of a searched value is at least half the value **and** at least 16 characters. Only the raw form is matched (after JSON decoding of the line), not pieces of its base64 or URL encoding. A line that holds the complete value is reported as complete only. For a compound value only its secret part is searched for and measured; see **Compound values** |
| Value next to a name | `NAME=value` or `"NAME": "value"` with a configured credential name, and a random-looking value of 20 or more characters |

- **Compound values:** in a URL or `user:password`, only the password (or the last path segment of a webhook URL) is searched for, so a host or database name beside a masked password is not reported. When the secret cannot be told apart (connection strings with `;`, query strings, JSON, several words, a password with characters such as `#` or `"`) or has under 16 characters, no pieces are reported, only the complete value.
- **Names:** those in `secretKeys` and `exposedSecretKeys`, and credential-named variables, leaving out locator endings such as `_ID` and `_URL`. A name counts even when its variable now holds the broker placeholder, so nothing can be compared.
- **Random-looking:** key characters only, with letters and digits and at least 10 distinct ones. Paths, URLs, `$VAR` references, word-like identifiers (`my_token_v2`) and the [dropped values](#dropped-matches) (placeholders, examples, fixtures, masked) are not reported, nor is a value with no fingerprint. The current value, and any piece of it, is left to the value match, so a piece below the limits is not reported by its name either, also when `...` or `***` marks the cut. Such a mark at the end of another value is not part of its last 4 or fingerprint.
- **Task:** it records `missing` (characters the longest piece is short of) with that piece's `last4`, or `byName: true`, until a complete match is found. A later shorter piece or name match does not replace a longer piece of the current value. A complete match or piece counts for later updates only while its fingerprint is that of the current value. The description shows the last 4 characters of what was found, not of the current value.
- **Judged:** a piece is of the current value, so a closed task does not suppress it. The task remembers the fingerprints of the value and the piece. A value found only by its name whose fingerprint a closed task holds is not filed again.

## Earlier tasks and judged keys

Before filing, the patrol reads all of this agent's leak tasks, open and closed (`GET /tasks?assignee=<agent>&source=leak-scan&fields=status,createdAt,metadata`, every page). If a read fails, reports a degraded agent scope (`scopeDegraded: true`), returns no task list, repeats a cursor or returns fewer tasks than the reported total, the run stops and writes nothing.

Each task remembers its keys as `fingerprints[]`: a SHA-256 of the value, never the value, and only when the secret part has 16 characters or more. [Private key matches](#private-key-matches) are the exception.

| Earlier state | A new match of the same key |
|---|---|
| Open task | Updates that task |
| Closed task, `cancelled` (false alarm) or `done` (revoked), or any other closed status | Not filed; counted as `already judged` |
| Closed task, and the exact value is still in the agent's settings | Filed again, and the task says it was not replaced, naming the closed task |

- **A different value is always reported**, even for the same env var, rule and provider.
- **Across kinds:** env-var and gitleaks tasks share one memory, so a rotated-away env value that gitleaks later finds in an old transcript stays closed.
- **Env-var tasks:** an open one is updated when there are new places or a new value. A complete or cut-off env-var match is of a value still in settings, so a closed task never suppresses it; a value found only by its name follows the table above.
- **Closing judges every key:** that includes keys a task holds but does not list among its 20. Check them all before closing, with the command under [Which scanner runs](#which-scanner-runs).
- **Unknown keys are reported again:** a short value or one whose secret cannot be isolated (connection strings with `;`, query strings, JSON) has no fingerprint (unless it is a [private key match](#private-key-matches)), and tasks filed before fingerprints existed have none. A rule task from that time that lists `keys[]` with fingerprints is remembered by those.
- **Limit:** a task keeps the newest 400 fingerprints. Older ones drop out, become unknown and can be filed again. A task at the limit no longer treats an unlisted key at an already counted place as new.

### Private key matches

A match with a private key armor header (`BEGIN ... PRIVATE KEY` or `PRIVATE KEY BLOCK`, in any case) has a fingerprint when at least 16 characters are left of it without armor lines, escapes and whitespace. This covers encrypted keys with header lines (`Proc-Type`, `DEK-Info`), diff or `grep` output and a match that spans two headers, so closing the task stops the same match from being filed again.

- **Of the match:** the fingerprint is a SHA-256 of the whole match without escapes, whitespace and armor lines in upper case. The same key printed with other text in it (line numbers, diff markers) is a different match and is reported again.
- **No characters:** a match whose key data cannot be told apart has no `last4`, and no pieces of it are searched for.
- **No key needed:** a match with a header and no key data in it is filed and remembered the same way.

## Dropped matches

A gitleaks match is not filed when its value is one of these, or when its [format proves it fake](#formats-that-prove-a-value-fake); when unsure it is kept. The run summary counts them by reason, for example `3 dropped (example 1, masked 1, placeholder 1)`. Env var values are not classified this way.

A match that holds one of the agent's own credential values (complete, encoded, or a reportable piece as under [Cut-off and named keys](#cut-off-and-named-keys)) is never dropped, whatever the reason.

A value is split into fields at whitespace and characters such as `:`, `,`, `@` and `=`, and is dropped only when every field is one of these or a neutral word such as `admin` or `token`. So `changeme:<real password>`, `fake:<real password>` and `${USER}:<real password>` are filed.

| Reason | Value |
|---|---|
| `example` | A published vendor example, such as the AWS documentation keys, anything ending `EXAMPLE`, or the jwt.io sample |
| `masked` | Runs of `*`, bullets, ellipses or `x`, or `REDACTED`, with at most 12 other telling characters still showing |
| `placeholder` | The broker placeholder, `<...>`, `${VAR}` or `{{...}}`, `your-...-here`, `changeme` or `replace_me` with nothing but neutral words around it, or one to three characters repeated |
| `fixture` | The word `fake`, `dummy`, `fixture`, `synthetic` or `mock`, or a run like `abcdefghij`, anywhere in the field (`ghp_fake_...`). `test` is kept: test-mode keys are real |
| `feature_name` | A dated API feature name (`oauth-2025-04-20`, `context-1m-2025-08-07`) on an `api-request` line |

### Formats that prove a value fake

These checks apply to the whole matched value. A value that only looks fake (`preview-key`, a token of repeated words with a correct checksum) is still filed, as is a match that cannot be found as written in its transcript line (gitleaks decoded it).

| Reason | Dropped | Kept |
|---|---|---|
| `bad_checksum` | A 40-character `ghp_`, `gho_`, `ghu_` or `ghs_` token whose last 6 characters are not the base62 CRC32 of the 30 before them ([GitHub's format](https://github.blog/engineering/platform-security/behind-githubs-new-authentication-token-formats/)) | `ghr_`, `github_pat_` and stateless `ghs_APPID_JWT` tokens, whose layout is not confirmed to be this one; any other length; a match followed by more token characters |
| `bad_private_key` | Text between the BEGIN and END markers with less base64 than any key of that type (300 characters for `RSA` and `DSA`, 200 for `OPENSSH`, 44 for `EC`, otherwise 48). Only runs of 16 or more count, so prose, code and `...` do not | Encrypted, wrapped, indented, line-numbered, coloured and JSON-escaped keys; a match that does not end with an END marker |
| `bad_jwt` | A header or payload that is not a JSON object, or a signature shorter than its `alg` can produce (RSA: a 512-bit key), counting any following lines of a wrapped token | `alg: none`, an unknown or absent `alg`, five-part tokens, headers with `zip`, `cty`, `enc` or `b64`, longer signatures (text may be glued on), and a token split over two quoted strings |
| `git_object` | Under `sourcegraph-access-token`, a bare 40-character hex value that is a git object in one of the agent's checked-out repos (`$WORKSPACE_PATH/repos`, else `$AGENT_HOME/workspace/repos`), or a commit id of another repository's Action that a `uses: owner/repo[/path]@<id>` line pins in their `.github/workflows` or `action.yml`/`action.yaml` files on disk. The value goes to `git cat-file` on stdin; pins are compared in memory | Any value when git or the repos are unavailable, including an object a shallow or partial clone does not hold (nothing is fetched). A pin that is only in git history, a transcript, a comment, a git-ignored or linked file, or a file that cannot be read or parsed |

## Which scanner runs

The sweep uses Betterleaks when version 2.0.3 or a later 2.x is on PATH, and gitleaks 8.21.4 or newer otherwise. gitleaks is being replaced, so task names and texts still say "gitleaks rule". A failed Betterleaks scan is not repeated with gitleaks.

- **No live validation.** Betterleaks can test a found key against its provider, which would send the key away. Every call passes `--validate=false --analyze=false`. Never add `-v`: in v2 it means validate, not verbose.
- **Nothing in the surroundings hides findings.** Betterleaks v2 loads no config or ignore file from what it scans, and the patrol drops every `BETTERLEAKS_*` variable from its environment. As with gitleaks, a line that holds `gitleaks:allow` is skipped; `betterleaks:allow` has no effect.
- **Same rule names.** Every rule the patrol treats specially or labels has the same id in both tools. Betterleaks moved passwords and credentials in URLs from `generic-api-key` to `generic-password` and `generic-credential-uri`, so those are only counted too.
- **Different matches.** Betterleaks no longer takes a bare 40-character commit id for a Sourcegraph token, and finds a JWT that is followed by `)`. Its larger rule set also covers more providers.

To list every match of a rule without its value:

```bash
set -o pipefail
betterleaks fs ~/.claude/projects --validate=false --analyze=false --allow-signature gitleaks:allow --silent --exit-code 0 --output - |
  jq -nr 'input
    | if .schema_version != "1" or .scan.state != "complete" then error("incomplete scan") else . end
    | .findings[] | select(.rule_id == "RULE") | "\(.location.path):\(.location.start_line)"' | sort -u
```

A non-zero exit means the check did not run. Only exit 0 with nothing printed means no matches.

Where only gitleaks is installed, use `gitleaks dir --redact -v --enable-rule RULE ~/.claude/projects`.

## Gitleaks rule tasks

There is at most one open task per agent and gitleaks rule, with `metadata.leakPatrol = { agentId, rule, firstSeen, lastSeen, sessionCount, sessions[], locationCount, locations[], keyCount, keys[], fingerprints[] }`. The matched value itself is never recorded.

- **One entry per key:** `keys[]` holds `{ kind, source, last4?, fingerprint?, count, example }`, one per distinct value, newest first, and the description lists one line for each. `source` is where it appeared (command output, file read, message, request log and so on), `count` is the number of file:line places and `example` is one of them. `fingerprint` (SHA-256) and `last4` exist only for values whose secret part has 16 characters or more; a [private key match](#private-key-matches) can have a `fingerprint` without `last4`. A value matched by two rules belongs to one of them.

- **Bounded size:** `locationCount` (unique file:line) and `sessionCount` are totals. `locations`, `sessions` and `keys` hold at most 20 entries each, newest first, in the metadata and the description. To list every match, use the command under [Which scanner runs](#which-scanner-runs).
- **Updates:** while the task is open, new matches update its totals, keys (merged by fingerprint), examples and `lastSeen` with `PATCH /tasks/{id}`. A changed total is the sign that something new was found. A match is new when its file:line is not among the stored examples and its line is newer than `lastSeen`; an untimestamped match is timed as under **Window**. A key missing from the task's fingerprints is also added, even at a counted place, but only when that list is complete. A rescan after a failed run therefore does not count the same lines twice.
- **Approximations:** a session already counted but no longer among the 20 stored ones is counted again, and so is an unstored match in a file with no timestamps. `keyCount` is approximate the same way, and a key without a fingerprint is listed again.
- **After closing:** its keys are not filed again (see [Earlier tasks and judged keys](#earlier-tasks-and-judged-keys)); a new key of the same type files a new task.
- **Env-var updates:** an open env-var task is updated by the same rules. One filed before this change has no place count, so its total reads `at least N`.
- **Older tasks:** if several tasks for one rule are open, only the newest is updated. A task that stored every location is cut to the bounded form on its first update.

## Retention

Claude Code keeps session transcripts in plaintext for 30 days by default and deletes older ones. The period is the `cleanupPeriodDays` setting, which can be set in any Claude Code settings file, including the managed settings the chart can mount for agent pods (`agent.provisioning.claudePolicy`, see [deploy-kubernetes-provisioning.md](deploy-kubernetes-provisioning.md)).

The patrol scans only transcripts that still exist. A shorter period narrows the window it can cover; a longer one keeps a leaked secret on disk longer. Shipwright adds no retention feature of its own. See the Claude Code [data usage documentation](https://code.claude.com/docs/en/data-usage) (Data retention).

## Rotating a leaked key

Each task's description has a **Human steps** section. Run the task through `/shipwright:hitl`, then:

```bash
rotate-leaked-key <task-id>
```

Do not run it when the task's steps say that it does not apply. This applies when the name is an env var on the agent; the helper refuses any other name, and any task marked `exposed`, before prompting. It also refuses names the platform manages outside env vars, such as `GH_TOKEN`, the Slack and voice tokens and the model sign-in values (the admin API rejects env writes of them, see [platform 18.0.0](./migration.md)), and says where to set them; the task's steps name the same place. For an exposed secret, set the new value on the secret in the secrets store (Connections tab, or Settings > Secrets for an account secret) and set no env var of that name, which would override it. Otherwise the task's steps name where to change it: the agent's **Model sign-in** card or secrets (Connections tab), an account secret (Settings > Secrets), or the deployment's own environment.

The helper reads `agentId` and `envVar` from the task, prompts for the new value with echo disabled (it is never accepted as an argument, so it stays out of shell history and transcripts), updates only that key with `PATCH /agents/{id}/envs`, and releases the task. It needs `SHIPWRIGHT_TASK_STORE_URL`, `SHIPWRIGHT_TASK_STORE_TOKEN`, `SHIPWRIGHT_API_URL` and `SHIPWRIGHT_ADMIN_API_KEY` in the local environment.

Also revoke the old key at its provider; updating the agent env does not invalidate the leaked value.

## Rotation only matters for keys the agent must hold

Rotating after a leak is a fallback. The better position is that the agent never has the key:

1. **Prefer MCP for credentialed access.** Give the agent an MCP tool that performs the action instead of handing it the API key.
2. **Best: a proxy MCP layer.** A proxy MCP server holds the real keys and exposes narrow tools; the agent only sees tool names and results. A key it never receives cannot appear in a transcript.
3. **Only keys that must be given to Claude Code stay in env vars.** Those are the ones the patrol protects and the rotation flow exists for.

## Future: auto-rotation providers

The manual flow is the only one implemented. The design leaves a seam: each known key type may later get an optional provider that mints a replacement and revokes the old key without human approval. When a provider exists for a key, the patrol would rotate it and resolve the finding itself and file no HITL task. Nothing of this ships today.
