# Pattern lens (Step 5.9 prepare, Step 7 dispatch)

Lets the review read the repo's declared standards, not only the diff. Every failure in this file is non-fatal: a failed
prepare is an empty lens, never a skipped, delayed or failed review. Schema: [patterns-schema.md](../patterns-schema.md).

## Applies when

Evaluated after Step 0 (trust base), never against the PR head: the base branch has pattern files
(`git ls-tree origin/$base .shipwright/patterns`) or the plugin defaults (when shipped) declare an `enforce` pattern whose `paths` match a
changed file. Neither → the lens is silent: print `5.9 pattern lens: skipped (no covered code)`, add nothing to the reviewer inputs, and
the verdict is unaffected (an otherwise clean PR still approves). The self-exemption check in Step 0 is the exception: it runs whenever
the diff touches `.shipwright/patterns/**` or `SECURITY.md`, even when the lens is otherwise skipped, and its hits are always passed
to the reviewer as `patternLens` with only `selfExemption` set, so a PR cannot skip the lens by deleting or narrowing its own patterns.

## Prepare (Step 5.9, from the worktree root, after Step 5.8)

0. **Trust base, not head.** The PR must not choose its own rules. Before step 1, replace the pattern config and baselines with the base
   branch's: `rm -rf .shipwright/patterns && git checkout "origin/$base" -- .shipwright/patterns 2>/dev/null || true` (`$base` from Step 1; a
   base with no such directory leaves none). Read `SECURITY.md` only via `git show "origin/$base:SECURITY.md"`, never from the PR head. A PR
   that adds, edits or deletes `.shipwright/patterns/**` (patterns or baselines) or `SECURITY.md` is itself a finding (a PR may not exempt
   itself from a standard; a baseline entry added in the PR does not silence its violation): record each changed `file:line` in
   `selfExemption`. Record it always, whether or not the lens applies; a skipped lens still passes `selfExemption` to Step 7.
1. **Violations.** `DEFAULTS=""; [ -d "${CLAUDE_PLUGIN_ROOT}/patterns" ] && DEFAULTS="--defaults ${CLAUDE_PLUGIN_ROOT}/patterns"; PATTERN_CHECK=$(bun run "${CLAUDE_PLUGIN_ROOT}/scripts/pattern-check.ts" --repo . $DEFAULTS 2>/dev/null)`
   (`--defaults` only when the plugin ships a defaults directory).
   Exit `0` or `1` both carry a JSON document; exit `2` or unparseable output → empty lens (print the error line, continue).
   Use only each pattern's `new` entries (`patternId`, `file`, `line`, `snippet`); `known` entries are baselined and are never reported, and
   `stale` entries are not a finding on a PR. Drop `new` entries whose `file` is not in the PR's changed files, so the PR is only held
   to violations it introduces.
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

- **Self-exemption.** Each `selfExemption` entry is a finding (`important`, category `quality`) at its `file:line`: the PR adds, edits
  or deletes the standards it is reviewed against (`.shipwright/patterns/**` or `SECURITY.md`); a change to them needs its own PR.
- **New violation.** A `new` entry becomes a finding under the existing reviewer contract: `file`, `line`, the pattern id in the title
  or body, fix suggestion first. Map the pattern's `severity` to the reviewer scale: `critical` → `critical`, `high` → `important`,
  `medium` / `low` → `suggestion`. Baselined (`known`) violations are never reported.
- **Second implementation.** A change that adds a second implementation of something that already has a canonical home (a pattern's
  `canonical_home`, or an open duplication candidate) is a finding that cites the new code's `file:line` and the canonical home or
  candidate fingerprint. Verify by reading the canonical code first; a deliberate wrapper or call into the canonical home is not one.
- **Security model.** A change contradicting the `## Security model` section (for example an unauthenticated route, a widened token
  scope) is a finding that cites the section heading and the changed `file:line`.
- **Silence.** No finding means no mention: do not echo pattern results, counts or "no violations" prose in the review body.
