---
name: leak-scan
description: "Scan this agent's {% product %} transcripts for the exact values of its own secret, credential-named and model sign-in variables, cut-off pieces of them and random-looking values beside those names, and file one HITL rotation task per leaked variable. Agent-scoped (repo-less tasks assigned to the agent); never prints a secret value. Flags: --cron ID, --dry-run (scan and report, file nothing)."
---

# Leak Scan

Agents run {% product %} with every configured env var in scope, so a secret can end up in a
session transcript. This patrol runs **on the agent itself** (the real values and
`~/{% include transcripts-dir %}` live there), finds transcript lines containing the exact value of one of the
agent's credential variables (raw, base64 or URL-encoded), a cut-off piece of one, or a random-looking value assigned
to a credential name, and files **one HITL task per leaked env
var** so a human rotates the key. A gitleaks sweep also keeps one open HITL task per matched
credential type. A key whose task was closed is not filed again, unless its value is still in the
agent's settings. It is a per-agent patrol, not a per-repo scan, and makes no code
changes.

The logic lives in `scripts/leak-scan/patrol.ts` (scanner core: `scripts/leak-scan/scanner.ts`).
The ledger is task metadata: each task carries `metadata.leakPatrol = { agentId, envVar,
firstSeen, lastSeen, sessionCount, sessions[], locationCount, locations[], sources[],
fingerprints[] }`, or for a gitleaks task `{ agentId, rule, firstSeen,
lastSeen, sessionCount, sessions[], locationCount, locations[], keyCount, keys[], fingerprints[] }`
(plus `notReplaced[]`, `partialFingerprints`, `partialPlaces`, `missing` with the piece's `last4`, or `byName` when they apply), where each
key is `{ kind, source, last4?, fingerprint?, count, example, facts? }` (`last4` and `fingerprint` only for
values whose secret part, such as the password in `user:password`, can be isolated and has 16+ characters;
a match with a private key header and 16+ characters beside its armor lines has a `fingerprint` either way). An env-var task has `facts` too (see [Evidence and verdict](#evidence-and-verdict)). The lists hold at most 20 entries, newest first; the counts are totals. `fingerprints` holds at most 400. There are no PatrolFinding rows.

## Patrol contract

- **Goal:** `leak-patrol`: no agent secret left in transcripts.
- **Scan:** `leak-scan`. Changes no code.
- **Fix:** Files human rotation tasks (`hitl: true`) in the same run as the scan.
- **Ratchet metric:** None.
- **Readiness check:** None.

---

## Setup: Parse Arguments

- `--cron ID` — the cron's id or name (falls back to `leak-patrol`, the name of the coding-specialty agent cron); used as `CRON_ID`.
- `--dry-run` — scan and print what would be filed; file nothing.

There is no repo parameter: the scan is per-agent, and its tasks are repo-less and assigned to the agent.

## Step 0: Preconditions

Confirm these are set (check presence only, e.g. `[ -n "$VAR" ] && echo yes`): `SHIPWRIGHT_API_URL`,
`SHIPWRIGHT_AGENT_ID`, `SHIPWRIGHT_AGENT_API_KEY`, `SHIPWRIGHT_TASK_STORE_URL`,
`SHIPWRIGHT_TASK_STORE_TOKEN`. If any is missing, print which one (by name) and stop.

**Never echo, print, log or write any env var value, and never `env`/`printenv`/`set` the
environment.** Reference variables by name only.

## Step 1: Scan and File

`SINCE` is derived by the script (also in `--dry-run`): it resolves `CRON_ID` to a cron, matching
its id or name, with `GET $SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/crons` (bearer
`$SHIPWRIGHT_AGENT_API_KEY`), reads `GET /agents/{id}/crons/{cronId}/runs`, and takes the
`startedAt` of the last run with `outcome: "completed"` that was not skipped. A failed or skipped
run does not advance it, and the first run has no `SINCE`, so it scans every transcript. If no
cron matches `CRON_ID` the script logs a warning and also scans every transcript. The
agent cron run log is the record of each run; nothing else is recorded. `--since ISO` overrides.

```bash
bun "{% plugin_root %}/scripts/leak-scan/patrol.ts" --cron "$CRON_ID"{% include leak-scan-projects-flag %} ${DRY_RUN:+--dry-run}
```

The script:

1. Calls `GET $SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/envs` (bearer
   `$SHIPWRIGHT_AGENT_API_KEY`) and reads `secretKeys`, `exposedSecretKeys` and the names in
   `env`. The response is masked; values come from `process.env`. It searches for:
   - every variable in `secretKeys`;
   - every name in `exposedSecretKeys`: secrets-store secrets delivered into the agent's env, whatever
     their name (platforms without the field add none);
   - credential-named variables: a whole `_`-separated part of the name is `TOKEN`, `KEY` or
     `SECRET`, or the name contains `PASSWORD`. Unless flagged, names ending in `_ID`, `_IDS`,
     `_URL`, `_URI`, `_PATH`, `_FILE`, `_DIR`, `_NAME`, `_HOST` or `_ENDPOINT`, and values that are
     URLs or filesystem paths, are left out;
   - model sign-in values: `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`
     and `CODEX_API_KEY`. When one is not in `process.env`, it is read from the environment of the
     script's parent processes (those names only).

   It logs the names it covers, never the values. Short or low-entropy values and the broker placeholder (`broker-managed`,
   `broker-managed:<org>`) are skipped. Credentials served by the
   credential broker (`GH_TOKEN`, `SHIPWRIGHT_AGENT_API_KEY`, `SHIPWRIGHT_TASK_STORE_TOKEN`,
   `SHIPWRIGHT_CHAT_SERVICE_TOKEN`) hold a placeholder in the session env, so the scan cannot
   match their real values and they are not reported as leaked.
2. Selects the transcripts changed after `SINCE` (by modification time, plus any whose date cannot be read; all of them without a `SINCE`), which this step and the next one read. One that no longer exists is passed over; one that cannot be read ends the run with an error. Scans them for lines newer than `SINCE` (`scanTranscripts`; the cron run-log lookup above), for three things:
   - **Complete values** of the searched variables, raw, base64 or URL-encoded.
   - **Cut-off pieces:** a contiguous piece of a searched value's raw form that is at least half the value and at least 16 characters. For a compound value (URL, `user:password`) only the secret part is searched for; when that cannot be isolated, no pieces are. The task records how many characters are missing (`missing`) from the longest piece found so far of the current value. A line with the complete value is never also a piece.
   - **Values next to a name:** `NAME=value` or `"NAME": "value"`, where `NAME` is in `secretKeys` or `exposedSecretKeys` or is credential-named (locator endings left out), whatever the variable holds now, including the broker placeholder. The value must have 20+ characters, look random (letters and digits, 10+ distinct characters, not a path, URL, reference or word-like identifier), not be a placeholder, example, fixture or masked value, and not be the current value or a piece of one, with or without a `...` or `***` cut mark (`byName`). One whose fingerprint only closed tasks hold is dropped and counted as already judged.
3. Runs the gitleaks sweep (`scripts/leak-scan/gitleaks.ts`) with Betterleaks when a v2 of it (2.0.3+) is on PATH, and with gitleaks (8.21.4+; older versions would write the report to a file) otherwise. Either runs over a temporary private folder holding one link per selected transcript, removed afterwards, with the report on stdout. Betterleaks always gets `--validate=false --analyze=false`, and never `-v`: validation sends the found keys to their providers. Findings name each transcript by its real path and are filtered per line to the since window (by the line's `timestamp`, else the next timestamped line's, else the previous one's). Matched values are read in memory only, never written, sent or tested against a provider. Examples, placeholders, masked values, fixtures and API feature names on `api-request` lines are dropped and counted by reason. So are values whose format proves them fake: a GitHub `ghp_`/`gho_`/`ghu_`/`ghs_` token with a wrong checksum (`bad_checksum`), private key markers around too little key data (`bad_private_key`), a JWT that does not decode or has a signature too short for its `alg` (`bad_jwt`), and, under the Sourcegraph rule, a git object id of a checked-out repo or an Action commit id its workflow or action files pin (`git_object`). A value that only looks fake, any doubt, and any value holding a searched value or a reportable piece of one are kept. If neither tool is usable (absent, wrong or unreadable version) it logs why (`...; skipping the gitleaks sweep`) and continues; if the scan fails it logs `gitleaks sweep failed; env-var scan continues` and files env-var tasks as usual. `generic-api-key`, `generic-password` and `generic-credential-uri` matches are not filed (these rules match most transcripts), only counted. Every other rule has at most one open HITL task per agent (`metadata.leakPatrol.rule`). While it is open, new matches `PATCH` its `metadata` and `description` (totals, `lastSeen`, keys, examples) and no second task is filed; a match is new when its file:line is not among the task's stored locations and its line is newer than `lastSeen` (or has no timestamp). A key missing from the task's complete `fingerprints` list is also new, even at a counted place. With nothing new the task is left alone and the rule counts as skipped. Once the task is closed, its keys are not filed again (see Dedup); a new key files a new one.
4. Groups findings per env var (earliest `firstSeen`, unique `sessions`) and gitleaks matches per distinct value, so one key is listed once with its count of places. Reads the agent's name from `GET /agents/{id}` (falls back to the id; an agent token currently gets 403).
5. Dedups against all of the agent's leak tasks, open and closed (see below).
6. Files the survivors with `POST /tasks/bulk`, then sends the updates of open tasks with
   `PATCH /tasks/{id}`. It writes nothing if any of those bodies contains a
   searched value, a reportable piece of one or an encoding of it, and replaces a matched gitleaks value in quoted text (paths, session ids, stored
   keys, agent name) with `[***]`. If a body still holds a matched value outside the script's own
   wording, all quoted text in that one task is replaced and the task is still filed.

### Dedup

Every leak task, closed ones included, is read with
`GET /tasks?assignee=$SHIPWRIGHT_AGENT_ID&source=leak-scan&fields=status,createdAt,metadata&limit=1000`,
following `nextCursor`. A failed or partial read stops the run before anything is written.

- **Open env-var task** (same `metadata.leakPatrol.agentId` and `envVar`): it is updated with new
  places or a value it does not hold; with nothing new the var is **skipped**
  (`Skipping {ENV_VAR} — leak task already active`). A different length of a piece is not a new value.
- **Judged keys:** a key whose fingerprint only closed tasks hold, `cancelled` (false alarm) or
  `done` (revoked), is **not filed again** and is counted as already judged. This covers env-var and
  gitleaks tasks alike.
- **Not replaced:** a key whose exact value is still in the agent's settings is filed again, and the
  task says it was not replaced. A complete or cut-off env-var match is always of such a value; a value
  found only next to its name is not, so a closed task settles it.
- **Private key matches:** a match with a private key armor header and 16+ characters beside its
  armor lines has a fingerprint, with no `last4` when the key cannot be isolated (encrypted with header
  lines, diff output, two headers, or no key in it), so closing its task judges it.
- **Unknown:** a different value is always reported. A key with no fingerprint (short, or its secret
  cannot be isolated and it is not such a private key match), one from a task filed without fingerprints, or one past the 400 limit is
  unknown and reported again.

### Task shape

`id` `leak-{agent}-{env-var}-{timestamp}`, `source: "leak-scan"`, `originKind: "cron"`,
`originRef: CRON_ID`, `repo: null`, `assignee: $SHIPWRIGHT_AGENT_ID` (agent tokens only see repo-less tasks assigned to them), `kind: dev`, `status: pending`,
**`hitl: true`**, and `metadata.leakPatrol`. The title and description name the agent; the description gives the env var, sources, last 4
characters (none when the secret part is under 16 or cannot be isolated; of the piece or named value when no complete match was found), place count and sessions (never the value) and has a **Human steps** section pointing at `rotate-leaked-key <task-id>`, which
reads the agent and env var from the task, prompts for the new value without echo, updates only
that key and releases the task. Humans run it through `{% cmd shipwright:hitl %}`. That applies only
when the name is in the `env` response, not in `exposedSecretKeys` and not a managed or model
sign-in name; otherwise the Human steps
say where else to rotate it.

### Evidence and verdict

Each task filed or updated follows the [patrol task standard](../../references/patrol-task-standard.md): its description has `Verdict:`, `Evidence:`, `Risk:` and `Recommendation:` lines, and it carries `acceptanceCriteria` (with a test decision), `complexity: 1` and `model: haiku`. The script writes all of it; add nothing from a transcript.

- **Facts** per key, never transcript text: `programs` (a fixed list, else `other`), `names` (known credential or header names), `destinations` (`this machine`, `inside the cluster`, a public host name, `public host` or `none seen`), `length`, `look` (`plain words` or `random-looking`), `missing`, and `inUse` (`yes`, `no`, or `not known` when the broker holds the credential or it cannot be compared). A host name is stored without user info, port, path or query, and as `public host` when it holds part of a matched value or looks like a token.
- **Verdict:** `real debt` for one of the agent's own values, `false alarm` for other values that are plain words, else `real debt` with an `Open question:` line.
- **Recommendation:** the next step; when other settings hold the value found beside a name, it and the Human steps name those settings, not the variable, and `rotate-leaked-key` does not apply; when no setting holds it (`inUse: no`), the title, steps and criteria ask only to check and revoke the found value, never to replace the variable; when the patrol cannot tell (`inUse: not known`), they ask to revoke the found value and replace the variable only if it then stopped working, without `rotate-leaked-key`; a false alarm asks to check one place and cancel; for a cut-off key it says whether guessing the rest of the secret part is practical (4 characters or fewer), or that this part was found complete.

### Where to rotate

Follow the task's Human steps. For a value found beside a name (`byName`) with `inUse: no`, only revoke it; with `not known`, revoke it and replace the variable only if it stopped working, never with `rotate-leaked-key`. Otherwise mint a replacement and revoke the old value at the provider, then:

| The value is | Set the new value |
|---|---|
| An exposed secret (listed in `exposedSecretKeys`, even if also in `env`) | On the secret in the secrets store: the agent's secrets (Connections tab), or Settings > Secrets for an account secret. Do not set an env var of that name: it would override the secret |
| Otherwise, a name the platform manages (stored Slack, voice, GitHub and platform tokens, Slack app details), listed in `env` or not | The place its Human steps name; the env routes refuse these names |
| Otherwise, a model sign-in value, listed in `env` or not | The agent's **Model sign-in** card (Connections tab); if it comes from an account secret, update that secret under Settings > Secrets |
| Otherwise, an env var on the agent (listed in `env`) | `rotate-leaked-key <task-id>` |
| Any other value not listed in `env` | Where it is set: the agent's secrets (Connections tab), an account secret (Settings > Secrets), or the deployment's own environment |

A self-hosted agent can also get either kind from its own deployment's environment.
`rotate-leaked-key` writes an env var, so it applies only to the env var row, and refuses a
managed or model sign-in name, a name that is not in `env`, or one whose task has `metadata.leakPatrol.exposed`.

## Step 2: Print Summary

Cap the final response at 3-5 lines:

```
LEAK SCAN COMPLETE — agent {id}: {N} leaked var(s), {R} gitleaks rule(s), {F} filed, {U} updated, {S} skipped (already active), {J} already judged, {I} generic match(es) ignored, {D} dropped ({reason counts})
{If filed: "HITL tasks: {ids}. Rotate with each task's Human steps"}  {If zero: "No leaks found."}
{If --dry-run: "Dry run — nothing filed."}
```

---

## Constraints (Do Not Violate)

- **Never print, log, persist or post a secret value** — not in task text, summaries, errors or
  temp files. Matched values stay in memory; at most the last 4 characters of a long one are shown.
- **Never test a matched value against a provider.**
- **One HITL task per leaked var**, `hitl: true`; never auto-rotate here.
- **One open task per gitleaks rule**, listing at most 20 example locations.
- **Never open a second task for a var with an active one**; update it.
- **Never file without reading the earlier tasks in full.**
- **Never store a value, or a hash of a short one**; only fingerprints from `maskValue`.
- **Use the Shipwright API** (`SHIPWRIGHT_API_URL` + agent key) for `secretKeys`, not any other
  admin surface. Which names are searched also follows the rules in Step 1.
- **No code changes, no repo writes, no git operations** at all.
- **`--dry-run` files nothing.**
