# Pattern lens (Step 5.9 prepare, Step 7 dispatch)

Lets the review read the repo's declared standards, not only the diff. Every failure in this file is non-fatal: a failed
prepare step adds nothing to the lens, never a skipped, delayed or failed review (a failed `pattern-check` is also named in the
posted body). Schema: [patterns-schema.md](../patterns-schema.md).

## Applies when

Evaluated after Step 0 (trust base), never against the PR head: the base branch has pattern files
(`git ls-tree origin/$base .shipwright/patterns`) or the plugin defaults (when shipped) declare an `enforce` pattern whose `paths` match a
changed file. Neither → the lens is silent: print `5.9 pattern lens: skipped (no covered code)`, add nothing to the reviewer inputs, and
the verdict is unaffected (an otherwise clean PR still approves). The self-exemption check in Step 0 is the exception: it runs whenever
the diff touches `.shipwright/patterns/**`, `.shipwright/suppressions.yml` or `SECURITY.md`, even when the lens is otherwise skipped, and its hits are always passed
to the reviewer as `patternLens` with only `selfExemption` set, so a PR cannot skip the lens by deleting or narrowing its own patterns or
exempting its own code.

## Prepare (Step 5.9, from the worktree root, after Step 5.8)

0. **Trust base, not head.** The PR must not choose its own rules. Before step 1, replace the pattern config and baselines with the base
   branch's: `rm -rf .shipwright/patterns && git checkout "origin/$base" -- .shipwright/patterns 2>/dev/null || true` (`$base` from Step 1; a
   base with no such directory leaves none). Read `SECURITY.md` only via `git show "origin/$base:SECURITY.md"`, never from the PR head. A PR
   may not exempt itself from a standard, so a change to `.shipwright/patterns/**` (patterns or baselines) or `SECURITY.md` is itself a
   finding (a baseline entry added in the PR does not silence its violation). List the changes with
   `git diff "origin/$base"...HEAD -- .shipwright/patterns SECURITY.md` (the working tree now holds the base copy, so never read it for
   this). The one exception is removals of baseline entries (`.shipwright/patterns/baselines/**`) or of allow-list entries (items of a
   detector's `allow`, `public` or `mounted_behind_auth` list, with comments that describe only those items): removals only tighten the
   standard. Judge them by the parsed entries at the merge base and at the head, not by diff lines (removing the last JSON entry also
   changes the comma above it). Removing a whole allow-list key from a pattern that `extends` a default is not an entry removal: the
   default list then applies and may allow more. Every other change is recorded, also in a diff that removes entries, as is every
   `SECURITY.md` change: record each changed `file:line` in `selfExemption`. Only such removals leave `selfExemption` empty. Record it
   always, whether or not the lens applies; a skipped lens still passes `selfExemption` to Step 7.

   **Exemptions** (`patternExemptions` in `.shipwright/suppressions.yml`) come from the base branch too. Also before step 1, replace the
   file with the base branch's copy, so the PR's own entries are ignored:
   `rm -f .shipwright/suppressions.yml && git checkout "origin/$base" -- .shipwright/suppressions.yml 2>/dev/null || true` (a base with no
   such file leaves none). A new or widened `patternExemptions` entry is self-exemption: a person has to approve it. Judge this by the
   parsed entries at the merge base and at the head, one entry per occurrence, never by diff lines:
   `git show "$(git merge-base "origin/$base" HEAD):.shipwright/suppressions.yml"` against
   `git show HEAD:.shipwright/suppressions.yml` (a missing file has no entries). Record in `selfExemption`, at the entry's `file:line`
   in the head file, each of: an added entry; a changed `pattern`, `file` or `snippet`; `accepted_risk` changed to `false_positive`;
   a later `expires`. Removals and narrowing are not recorded, nor is an edit to only `reason`, `addedBy` or `date`; changes to the
   `suppressions` (CVE) list are out of scope. Record these even when the lens is skipped and even if no pattern file changed.
1. **Violations.** `--base` takes the merge base, so only violations the PR introduces are `new`. Run as one Bash call:

   ```bash
   DEFAULTS=""; [ -d "${CLAUDE_PLUGIN_ROOT}/patterns" ] && DEFAULTS="--defaults ${CLAUDE_PLUGIN_ROOT}/patterns"
   BASE_SHA=$(git merge-base "origin/$base" HEAD)
   PATTERN_CHECK=$(bun run "${CLAUDE_PLUGIN_ROOT}/scripts/pattern-check.ts" --repo . --base "$BASE_SHA" $DEFAULTS 2>/dev/null); PATTERN_EXIT=$?
   PATTERN_LENS_ERROR=$(jq -Rrs --arg code "$PATTERN_EXIT" --arg real "$(pwd -P)" --arg wt "$PWD" --arg plugin "$(cd "${CLAUDE_PLUGIN_ROOT}" && pwd)" --arg home "$HOME" '
     ([fromjson?][0] // {}) as $j
     | if ($code == "0" or $code == "1") and $j.patterns then ""
       else ($j.errors // [] | join("; ")) as $e
       | if $e == "" then "pattern-check exited \($code) without a JSON error" else $e end
       | reduce ($real, $wt, $plugin, $home | select(. != "" and . != "/")) as $p (.; split($p + "/") | join("") | split($p) | join("."))
       | gsub("\\s+"; " ") | .[:300]
       end' <<< "$PATTERN_CHECK")
   echo "PATTERN_LENS_ERROR=$PATTERN_LENS_ERROR"
   [ -n "$PATTERN_LENS_ERROR" ] || jq -c '[.patterns[].new[]]' <<< "$PATTERN_CHECK"
   ```

   (`--defaults` only when the plugin ships a defaults directory). The error line comes from the JSON `errors[]`, with local paths
   removed. When `PATTERN_LENS_ERROR` is set there are no violation findings, steps 2-4 still run, and the main thread carries the line
   to Step 10 ([verdict-folding.md](verdict-folding.md)).
   Use only each pattern's `new` entries (`patternId`, `file`, `line`, `snippet`); `known` entries are baselined and are never reported, and
   `stale` and `staleExemptions` entries are not a finding on a PR. Drop `new` entries whose `file` is not in the PR's changed files.
2. **Patterns.** Read the merged pattern set (ids, `description`, `canonical_home`, `kind`) for `exemplar` and `enforce` patterns whose
   `paths` cover a changed file. These define "already has a canonical home".
3. **Open duplication candidates.** `curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" "$SHIPWRIGHT_TASK_STORE_URL/patrol-findings?cronId=duplication-patrol&repo={url-encoded-org/repo}&status=open&limit=200"` and again with `&status=ready_to_propose` (both count as open);
   keep entries whose files overlap the changed files. Failure → none.
4. **Security model.** When a changed file is security-sensitive (auth, tokens, scope, secrets, egress, workflows, Dockerfiles), Read the
   `## Security model` and `## Not vulnerabilities` sections of the root `SECURITY.md` as of the base branch (`git show "origin/$base:SECURITY.md"`). Behaviour that section lists as by design is not a finding.

## Reviewer inputs (Step 7)

Pass `patternLens` to the reviewer as paths and short lists, never pasted files: `selfExemption` (Step 0 hits), new violations, covered
patterns with `canonical_home`, overlapping duplication candidates, and the `SECURITY.md` excerpt when read. When the lens was skipped
but `selfExemption` is non-empty, pass `patternLens` with only `selfExemption`. Reviewer rules:

- **Self-exemption.** Each `selfExemption` entry is a finding (`important`, category `quality`) at its `file:line`: the PR changes
  the standards it is reviewed against (`.shipwright/patterns/**` or `SECURITY.md`); such a change needs its own PR. For a new or
  widened `patternExemptions` entry the finding instead says a person has to approve the exemption, naming its pattern id and file
  (never its `snippet`). Removed baseline, allow-list or exemption entries are never recorded and are no finding.
- **New violation.** A `new` entry becomes a finding under the existing reviewer contract: `file`, `line`, the pattern id in the title
  or body, fix suggestion first. It is a `suggestion` whatever the pattern's `severity` (`critical`, `high`, `medium`, `low`), so
  a hit on its own never withholds approval; raise it only for a defect at that line that you have verified yourself. Baselined
  (`known`) violations are never reported.
- **Second implementation.** A change that adds a second implementation of something that already has a canonical home (a pattern's
  `canonical_home`, or an open duplication candidate) is a finding that cites the new code's `file:line` and the canonical home or
  candidate fingerprint. Verify by reading the canonical code first; a deliberate wrapper or call into the canonical home is not one.
- **Security model.** A change contradicting the `## Security model` section (for example an unauthenticated route, a widened token
  scope) is a finding that cites the section heading and the changed `file:line`.
- **Silence.** No finding means no mention: do not echo pattern results, counts or "no violations" prose in the review body. The
  one exception, a lens load error, is added to the body by the main thread, not the reviewer.
