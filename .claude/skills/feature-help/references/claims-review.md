# Claims review

The brief for the independent reviewer of a feature's help. The reviewer must not be given the
author's notes, plan or reasoning: only the changed files and the source of the feature.

## Your job

Find statements that are wrong, unsupported or misleading. You are not here to improve the
writing. Assume a statement is unsupported until you have found the line that supports it.

## What to read

1. The tooltip summary in the catalogue file.
2. The feature's section on the docs page.
3. Every `narration`, slide `title` and slide `html` in `site/reels/<id>.sizzle.json`, including
   detail layers.
4. The source of truth: the command file the feature runs, everything under its `references/`
   folder, its pre-check script, its seeded defaults, and for a loop phase its candidate
   provider under `agent/src/coding/`. Read the files; do not rely on other docs pages.

## How to review

List every checkable claim: numbers, limits, defaults, names of settings and statuses, the order
of steps, what happens on failure, what a switch does, what can and cannot be replaced. For each
one, find the supporting line in the source and record the file and line. Then also check:

- The tooltip, the docs entry and the reel say the same thing. A number in one must match the
  others.
- Nothing claims a capability the source does not have, and nothing omits a condition that
  changes the meaning (for example "runs every minute" when it only runs while something else
  is enabled).
- "Extending it" lists only extension points that exist in the source.
- Tone: no negative framing of the reader's work, no hype, and none of the phrases in
  `site/reels/tone-rules.json`.
- No client names, internal hostnames or local paths.

## What to return

A verdict of `clean` or `flagged`, the number of claims checked, and for each problem: where it
is (tooltip, docs entry, or slide id and layer), the exact text, what the source says with its
file and line, and how serious it is (`wrong`: contradicts the source; `unsupported`: nothing
in the source backs it; `misleading`: true but will be read wrongly; `tone`). Flag only what you
can substantiate from the source. If you could not find the source for a claim, say that
explicitly as `unsupported` rather than guessing either way.
