---
name: feature-help
description: >-
  This skill MUST activate whenever adding or changing the help for an admin console feature:
  its tooltip, its entry on the docs site, or its narrated reel. Triggers on "add a tooltip",
  "write the docs entry for this cron", "make a reel", "sizzle reel for", "bring this up to the
  tooltip standard", "feature help", "review this reel", or any edit under `site/reels/`,
  `site/public/reels/`, `admin/src/coding/loop-cron-docs.ts`, `plugins/shipwright/scripts/system-cron-text.ts`, an area overview
  in `admin/src/coding/help-catalogue.ts` or `admin-console-glossary.mdx`, or the cron reference
  sections of `site/src/content/docs/cron-jobs.mdx` and `system-crons.mdx`.
  It holds the four-part standard, the exact procedure and commands, the tone and brand rules,
  and the independent claims review every reel must pass before a person is asked to look.
---

# feature-help

Every feature in the admin console gets the same four things. This skill is how to produce and
check them so that a person only has to look when something is flagged.

## The standard

| # | Part | Rule | Enforced by |
|---|---|---|---|
| 1 | Tooltip | One or two sentences, at most 280 characters, plain words | catalogue unit tests |
| 2 | Link | "Learn more" goes to the feature's own section on shipwrightharness.com | drift guard (anchor must exist) |
| 3 | Docs entry | First paragraph is the tooltip, word for word. Then **Schedule**, **Produces**, **Outcomes**, what turning it off does, **Extending it** (a table), **Learn more** | drift guard + Playwright spec |
| 4 | Reel | A narrated deck embedded in that section: what it is, how it works, how to extend it. Five minutes or less with every detail layer opened | `scripts/reels.unit.test.ts`, `site/tests/reels.spec.ts` |

A **feature** is something a person turns on, opens or configures: a cron, a console page, a card.
A column header, filter or badge is a *term*. Terms keep parts 1 and 2 only and link to their
feature's page.

## Two kinds of feature

| Kind | Tooltip catalogue | Docs entry | Entry format |
|---|---|---|---|
| **Cron** (agent cron or per-repo system cron) | `loop-cron-docs.ts` or `system-cron-text.ts` | its `<h3 id>` on `cron-jobs.mdx` or `<h2 id>` on `system-crons.mdx` | Schedule, Produces, Outcomes, turning it off, Extending it, Learn more |
| **Console area** (a page or card of the admin console) | `help-catalogue.ts` | an overview `<h3 id>` at the top of the area's group on `admin-console-glossary.mdx` | see [references/console-area.md](references/console-area.md) |

The procedure below is written for crons. For a console area, read
[references/console-area.md](references/console-area.md) first: it replaces steps 2 to 4 and
says where the header tooltip goes.

## Before you start

- Read `site/brand/BRAND.md` section 4 and the `shipwright-brand` skill. The build applies the
  brand for you; you still need to know what correct looks like when you check the result.
- **Write from the source, never from memory or older docs.** Open the command file, its
  `references/` folder, any pre-check script, the seeded schedule, and the candidate provider
  under `agent/src/coding/` if the feature is a loop phase. Keep a list of what you read.
- This repository is public: no client names, internal hostnames, secrets or local paths.

## Procedure

1. **Branch from `main`, never from another feature's branch.** One feature, one pull request.
   Before any later push, confirm the pull request is still open (`gh pr view <n> --json state`);
   a push to a merged branch is silently lost.
2. **Tooltip.** Add or adjust the catalogue entry (`loop-cron-docs.ts` for an agent cron,
   `system-cron-text.ts` for a per-repo system cron). Say what it does and what turning it off does.
3. **Docs entry.** In the feature's section (`<h3 id>` on `cron-jobs.mdx`, `<h2 id>` on
   `system-crons.mdx`), make the first paragraph the tooltip verbatim, then the labelled parts in
   the table above. Add `<Reel name="<id>" title="..." length="3 to 4 min" />` directly after the
   first paragraph. If you used a source file the page does not yet track, add it to that page's
   list in `site/docs-source-map.json`.
4. **Reel deck.** Write `site/reels/<id>.sizzle.json` following
   [references/reel-outline.md](references/reel-outline.md).
5. **Build.** From `site/`:
   `SIZZLE_PLUGIN_DIR=<sizzle plugin dir> bun scripts/build-reel.ts <id>`
   It needs ffmpeg and the Python packages in `site/scripts/reel-requirements.txt`
   (`site/reels/README.md` has the setup). Every reel is narrated in the one voice pinned in
   `site/reels/voice.json`; do not change that file for a single reel. The build fails over
   five minutes; cut narration and rebuild. Without the tools, push the deck anyway: on a pull
   request from a branch of this repository the Reels workflow builds the reel and commits it
   to the branch, and steps 6 and 7 wait for that commit (`git pull` it first).
6. **Scripted checks.** All must pass:
   `bun test scripts/reels.unit.test.ts scripts/loop-cron-docs.unit.test.ts scripts/system-crons-docs.unit.test.ts scripts/help-catalogue-docs.unit.test.ts scripts/docs-source-map.unit.test.ts site/scripts`
   (for a console area, also the unit or smoke test file of the page you added the tooltip to),
   `bunx biome lint . --diagnostic-level=error`, `task check-strings`, and from `site/`
   `bun run build:check`.
7. **Look at it.** Serve the build (`bunx astro preview --port <free port>`) and run
   `bunx playwright test tests/reels.spec.ts tests/docs-cron-jobs.spec.ts` against it with a
   config whose `baseURL` is that port (the default port is often taken by another worktree).
   Then screenshot the start screen and two slides and confirm with your own eyes: the logo
   lockup, green Start and Play buttons, the display font on headings, nothing overflowing.
8. **Claims review.** Hand the result to a reviewer that has not seen your reasoning, with the
   brief in [references/claims-review.md](references/claims-review.md). Fix what it flags and
   review again, once. Anything still flagged goes in the pull request description under
   **Needs a human** and the pull request is opened as a draft.
9. **Pull request.** Title `docs(site): add the <feature> reel` (or `... entry with a narrated
   reel` when the entry is new). Stage files by name. List the source files each claim was
   verified against.

## Running it for many features

Two workflow scripts in `.claude/workflows/` run this procedure for a list of features, one
worktree, one branch and one pull request each, without a person in the loop:

| Workflow | What it does |
|---|---|
| `feature-help` | Per feature: author (steps 1 to 7), independent claims review, one fix round, second review, a last correction of only the points still open with a check of only that correction, then the pull request. Still flagged after that: opened as a draft with **Needs a human**. |
| `feature-help-resolve` | Per draft: fix only the findings still open, verify only those fixes, then mark the pull request ready or leave it a draft with what remains. |

Start a Claude Code session in this repository on a machine that can build a reel (step 5)
and ask it to run the workflow by name with these arguments:

```json
{
  "repo": "<absolute path of this checkout>",
  "worktreeRoot": "<absolute path of a folder for the per-feature worktrees>",
  "sizzleDir": "<absolute path of the installed sizzle plugin>",
  "screenshotDir": "<absolute path of a scratch folder for the check screenshots>",
  "session": "<session link for the commit trailer>",
  "features": [
    { "id": "entropy-patrol", "kind": "system-cron", "page": "system-crons.mdx", "tag": "h2" },
    { "id": "shipwright-merge", "kind": "agent-cron", "page": "cron-jobs.mdx", "tag": "h3" },
    { "id": "tasks-overview", "kind": "console-area", "page": "admin-console-glossary.mdx", "tag": "h3", "group": "Tasks" }
  ]
}
```

`feature-help-resolve` takes `repo`, `worktreeRoot`, `sizzleDir` and `session`, plus `items`: one
`{ "id", "pr", "findings" }` per draft, with the findings copied from its **Needs a human** section.

What running it over 18 features taught us:

- Reviewing everything again after each fix does not settle: a fresh full review of a
  four-minute reel nearly always finds one more point. So the runner reviews in full twice at
  most, then checks only the corrections. Use `feature-help-resolve` the same way for a draft
  that is still open afterwards.
- Features that write to the same page still merge cleanly as long as each keeps to its own
  section and catalogue entry. `site/docs-source-map.json` is the exception: parallel features
  leave it alone and one follow-up change adds their sources.
- A pull request can merge within minutes of going green. Every later step confirms it is
  still open before pushing.

## Tone

- Plain, direct, engineer to engineer. No hype, no jokes, no rhetorical questions.
- **Positive framing.** Describe what the feature does for the reader. Do not open on what goes
  wrong, and do not use idioms that cast the reader's work as failing. A phrase a reviewer has
  rejected goes in `site/reels/tone-rules.json`, which the tests enforce.
- Narration is written for the ear: short sentences, no symbols, paths, code or abbreviations.
  The slide shows; the voice explains why it matters.

## What is checked by script, and what is not

Scripts check structure, length, branding and banned phrases. They cannot tell whether a
sentence is true. That is what the claims review is for, and it is the only part that needs
judgment. A reel that passes both is ready to merge without a person watching it.
