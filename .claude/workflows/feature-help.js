export const meta = {
  name: 'feature-help',
  description: 'For each feature: write its tooltip, docs entry and reel, review the claims independently, and open one pull request',
  whenToUse: 'Bring admin console features up to the four-part help standard (tooltip, link, docs entry, reel), one independent pull request each',
  phases: [
    { title: 'Author', detail: 'one agent per feature writes and builds in its own worktree' },
    { title: 'Review', detail: 'an independent agent traces every claim to the source' },
    { title: 'Fix', detail: 'one round of fixes for flagged features, then a second review' },
    { title: 'Ship', detail: 'push and open one pull request per feature' },
  ],
}

const REPO = args.repo
const SIZZLE = args.sizzleDir
const SESSION = args.session
const features = args.features

const WORKTREES = args.worktreeRoot
const SHOTS = args.screenshotDir
const wt = f => `${WORKTREES}/shipwright-help-${f.id}`
const branch = f => `docs/help-${f.id}-reel`

const AUTHOR_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['done', 'blocked'] },
    blockedReason: { type: 'string' },
    commit: { type: 'string' },
    filesChanged: { type: 'array', items: { type: 'string' } },
    sourcesRead: { type: 'array', items: { type: 'string' } },
    reelSeconds: { type: 'number' },
    slides: { type: 'number' },
    tooltip: { type: 'string' },
    checks: {
      type: 'object',
      properties: {
        unitTests: { type: 'string' },
        lint: { type: 'string' },
        bannedStrings: { type: 'string' },
        siteBuild: { type: 'string' },
        browserSpec: { type: 'string' },
        visualCheck: { type: 'string' },
      },
      required: ['unitTests', 'lint', 'bannedStrings', 'siteBuild', 'browserSpec', 'visualCheck'],
    },
    notes: { type: 'string' },
  },
  required: ['status', 'filesChanged', 'sourcesRead', 'checks'],
}

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['clean', 'flagged'] },
    claimsChecked: { type: 'number' },
    sourcesRead: { type: 'array', items: { type: 'string' } },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          where: { type: 'string' },
          text: { type: 'string' },
          sourceSays: { type: 'string' },
          sourceRef: { type: 'string' },
          severity: { type: 'string', enum: ['wrong', 'unsupported', 'misleading', 'tone'] },
        },
        required: ['where', 'text', 'sourceSays', 'severity'],
      },
    },
  },
  required: ['verdict', 'claimsChecked', 'findings'],
}

const SHIP_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['opened', 'failed'] },
    prUrl: { type: 'string' },
    prNumber: { type: 'number' },
    draft: { type: 'boolean' },
    failedReason: { type: 'string' },
  },
  required: ['status'],
}

const isArea = f => f.kind === 'console-area'
const common = f => `
Feature: \`${f.id}\` (${f.kind}${isArea(f) ? `: ${f.covers}` : ''}). Its docs section is \`<${f.tag} id="${f.id}">\` in \`site/src/content/docs/${f.page}\`${isArea(f) ? `, the overview entry that must be first in the "${f.group}" group` : ''}.
Git repository (do not edit files here, use it only for git commands): ${REPO}
Your worktree: ${wt(f)} on branch \`${branch(f)}\`. Use absolute paths; your shell's working directory is not the repository.
`

const authorPrompt = (f, i) => `You are bringing one admin console feature up to the Shipwright "feature help" standard: a short tooltip, a docs entry, and a narrated reel.
${common(f)}
Set up:
1. \`git -C ${REPO} fetch origin main\`
2. If ${wt(f)} does not exist: \`git -C ${REPO} worktree add ${wt(f)} -b ${branch(f)} origin/main\`. If it exists, use it as it is.
3. In the worktree run \`bun install\`, and in its \`site/\` folder run \`bun install\`. If either changes a \`bun.lock\`, restore it with \`git checkout -- <file>\`; never commit lockfile or package.json changes.

Then read ${wt(f)}/.claude/skills/feature-help/SKILL.md and every file in its \`references/\` folder, and follow the procedure there, steps 2 to 7, for this feature. Specifics for this run:
${isArea(f) ? `- This is a console area. Follow \`references/console-area.md\` exactly: the catalogue entry in \`admin/src/coding/help-catalogue.ts\`, the overview entry first in its glossary group with every labelled part, the reel deck to the console-area outline, and the header tooltip.
- ${f.platform
    ? 'This area\'s page is rendered by the platform package, which cannot be edited from this repository. Write the catalogue entry, docs entry and reel only. Do not attempt a header tooltip, and say in `notes` that it is deferred to the platform repository.'
    : 'Add the header tooltip with `renderHelpTip` beside the page or card title, once per page, and extend that page\'s existing unit or smoke test to assert it. Run that test file.'}
${f.placement ? `- Placement, overriding "first in the group" for this run: ${f.placement}` : ''}
- Several areas are being written at the same time in other worktrees. Keep your edits to \`help-catalogue.ts\` and the glossary page confined to this area's own entry and section so they merge cleanly: do not reorder, reformat or re-wrap anything else in either file.
- Leave every other entry in the glossary group exactly as it is. In "How to read it", link to those term entries by their anchors instead of redefining them.
- Run the full procedure\'s scripted checks plus \`bun test scripts/help-catalogue-docs.unit.test.ts\`.
- (The next bullet about an existing docs section applies only if this area\'s id already has a section: keep its meaning, and move it to the top of the group.)` : ''}
- The docs section already exists with Schedule, Produces, Outcomes and Learn more. Keep what is accurate, correct anything that the source contradicts, and add what the standard requires and the section lacks (what turning it off does, and an "Extending it" table of real extension points). Do not change the first paragraph unless the tooltip changes with it; they must stay word for word identical, and the tooltip must be one or two sentences.
- ${f.kind === 'system-cron'
    ? 'This is a per-repo system cron. Its seeded definition is in `task-store/src/system-cron-service.ts` (DEFAULT_SYSTEM_CRONS); follow its prompt to the command or skill it runs under `plugins/shipwright/`, and read that, its references and any pre-check script. The tooltip catalogue is `plugins/shipwright/scripts/system-cron-text.ts`.'
    : 'This is an agent cron. Its seeded definition is in `admin/src/coding/coding-specialty-defaults.ts`; follow its prompt to the command or skill it runs under `plugins/shipwright/`, and read that, its references and its pre-check script. The tooltip catalogue is `admin/src/coding/loop-cron-docs.ts`.'}
- Add \`<Reel name="${f.id}" title="..." length="3 to 4 min" />\` directly after the section's first paragraph.
- Build the reel from \`${wt(f)}/site\` with: \`SIZZLE_PLUGIN_DIR=${SIZZLE} bun scripts/build-reel.ts ${f.id}\`. It needs ffmpeg and the Python packages in \`site/scripts/reel-requirements.txt\`; if it stops for want of either, or on a voice file whose checksum does not match, do not work around it: return status "blocked" with that message.
- For step 7 use port ${4410 + i} for \`bunx astro preview\`, write a temporary Playwright config pointing \`baseURL\` at it (delete the config and \`test-results\` afterwards), and stop the preview server when you finish. Take the screenshots into ${SHOTS}/help-${f.id}/ and look at them.
- Commit your work on the branch with one signed commit: \`git commit -S -m "${isArea(f) ? `feat(admin): add the ${f.id} overview tooltip, docs entry and reel` : `docs(site): add the ${f.id} reel`}" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
Claude-Session: ${SESSION}"\`. Stage files by name (the deck, the built reel and its audio folder, the docs page, the catalogue file if changed, and for a console area the page file and its test). **Do not push and do not open a pull request**; a later step does that after an independent review.

Do not edit \`site/docs-source-map.json\`: several features are being written at once and that file would conflict. If the page should track a source file it does not list yet, name the file in \`notes\` under "source map:" and it will be added afterwards in one change. Show any helper or script by the command a person can really run (the real path and invocation), never by a name that is not on the path.

Do not edit any file outside what this one feature needs. Do not touch other features' reels, the tests, the build script or the skill. If something in those looks wrong, say so in \`notes\`.

Return the structured result: every check's outcome in a few words (say "failed: ..." honestly if one failed), the source files you actually read, the reel's measured length in seconds as printed by the build, the slide count, and the final tooltip text.`

const reviewPrompt = f => `You are the independent reviewer for one feature's help. You have not seen how it was written and must not look for the author's notes.
${common(f)}
Read ${wt(f)}/.claude/skills/feature-help/references/claims-review.md and do exactly what it says for feature \`${f.id}\`.

What changed is \`git -C ${wt(f)} diff origin/main...HEAD --stat\` (read the full diff of the docs page, the catalogue and \`site/reels/${f.id}.sizzle.json\`; skip the built HTML and audio). The source of truth is the code and command files in that same worktree.

This is a read-only review: do not edit, commit, build or push anything. Be skeptical: a claim counts as supported only when you have opened the source and found the line. Return the structured verdict. \`verdict\` is "flagged" if there is at least one finding of severity wrong, unsupported or misleading; tone-only findings also make it "flagged".`

const fixPrompt = (f, review) => `An independent reviewer checked the help you are responsible for and flagged problems. Fix them.
${common(f)}
Read ${wt(f)}/.claude/skills/feature-help/SKILL.md first. The findings, as JSON:

${JSON.stringify(review.findings, null, 2)}

For each finding, open the source the reviewer cites and decide: if the reviewer is right, correct the tooltip, docs entry and reel so all three agree with the source; if the reviewer is wrong, leave the text and explain why in \`notes\`, citing the source line. Keep the docs entry's first paragraph identical to the tooltip.

If you changed the deck, rebuild from \`${wt(f)}/site\` with \`SIZZLE_PLUGIN_DIR=${SIZZLE} bun scripts/build-reel.ts ${f.id}\`. Then rerun the scripted checks from step 6 of the skill. Commit with one signed commit (\`git commit -S -m "docs(site): correct the ${f.id} help after claims review" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
Claude-Session: ${SESSION}"\`), staging files by name. Do not push and do not open a pull request. Do not edit anything outside this feature's files.

Return the same structured result as an author would, with \`notes\` covering each finding: fixed, or disputed and why.`

const shipPrompt = (f, author, review, rounds) => {
  const flagged = review.verdict === 'flagged'
  return `Publish one finished feature as a pull request. Do not change any content.
${common(f)}
1. From ${wt(f)} run \`bun test scripts/reels.unit.test.ts scripts/loop-cron-docs.unit.test.ts scripts/system-crons-docs.unit.test.ts scripts/help-catalogue-docs.unit.test.ts scripts/docs-source-map.unit.test.ts site/scripts\` and \`bunx biome lint . --diagnostic-level=error\`. If either fails, return status "failed" with the reason and stop.
2. Confirm \`git -C ${wt(f)} status --short\` shows nothing uncommitted except possibly lockfiles (restore those). Confirm the branch is ahead of origin/main.
3. \`git -C ${wt(f)} push -u origin ${branch(f)}\`
4. Open the pull request against \`main\` with \`gh pr create --repo app-vitals/shipwright --head ${branch(f)} --base main${flagged ? ' --draft' : ''} --title "${isArea(f) ? `feat(admin): add the ${f.id} overview tooltip, docs entry and reel` : `docs(site): add the ${f.id} reel`}" --body-file <file>\`. Write the body to a temp file first. The body must be brief and contain, in this order:
   - One sentence: what this adds (${isArea(f) ? `the overview tooltip, docs entry and narrated reel for the \`${f.id}\` console area${f.platform ? '; the header tooltip is deferred to the platform repository' : ''}` : `the narrated reel for \`${f.id}\` and any corrections to its docs entry or tooltip`}).
   - Bullets: the reel's length (${author.reelSeconds ? Math.round(author.reelSeconds) + ' seconds with every detail layer' : 'as measured by the build'}) and slide count (${author.slides || 'see deck'}); what changed in the docs entry; the tooltip text if it changed.
   - "Verified against:" followed by these source files as a list: ${JSON.stringify((author.sourcesRead || []).filter(p => !p.includes('.claude/skills/')).map(p => p.replace(/^.*shipwright-help-[a-z0-9-]+\//, '')))}
   - "Claims review:" ${review.claimsChecked} claims checked by an independent reviewer, ${rounds} round(s), verdict ${review.verdict}.
${flagged ? `   - A section headed "## Needs a human" listing each unresolved finding (where, the text, what the source says):\n${JSON.stringify(review.findings, null, 2)}` : ''}
   - The last two lines, exactly:
     🤖 Generated with [Claude Code](https://claude.com/claude-code)

     ${SESSION}
   This repository is public: the body must not contain local file paths under /Users, client names or internal hostnames. Source files are listed by repo-relative path only.
5. Return the pull request URL and number, and whether it is a draft.`
}

const TFIX_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['done', 'blocked'] },
    perFinding: { type: 'array', items: { type: 'object', properties: { where: { type: 'string' }, action: { type: 'string', enum: ['fixed', 'disputed'] }, newText: { type: 'string' }, sourceRef: { type: 'string' }, reason: { type: 'string' } }, required: ['where', 'action'] } },
    reelSeconds: { type: 'number' },
  },
  required: ['status', 'perFinding'],
}
const VERIFY_SCHEMA = {
  type: 'object',
  properties: {
    allResolved: { type: 'boolean' },
    perFinding: { type: 'array', items: { type: 'object', properties: { where: { type: 'string' }, resolved: { type: 'boolean' }, why: { type: 'string' } }, required: ['where', 'resolved'] } },
    newProblemsInThisEdit: { type: 'array', items: { type: 'object', properties: { where: { type: 'string' }, text: { type: 'string' }, sourceSays: { type: 'string' }, sourceRef: { type: 'string' } }, required: ['where', 'text', 'sourceSays'] } },
  },
  required: ['allResolved', 'perFinding', 'newProblemsInThisEdit'],
}

const targetedFixPrompt = (f, findings) => `An independent reviewer left findings open on the help for the \`${f.id}\` feature. Resolve them. This is the last pass, so be exact.
${common(f)}
First read ${wt(f)}/.claude/skills/feature-help/SKILL.md. Open findings, as JSON:
${JSON.stringify(findings, null, 2)}

For each finding, open the source the reviewer cites and read the lines yourself.
- If the reviewer is right, change the text so it states exactly what the source supports, including the condition the reviewer says is missing. Prefer the smallest wording change that makes the statement true: add the condition, or drop the unsupported clause. Do not add new claims while fixing, and do not rewrite sentences that were not flagged.
- Keep the tooltip, the docs entry and the reel consistent: if the same wording appears in more than one, fix all of them. The docs entry's first paragraph must stay word for word identical to the tooltip.
- If, after reading the source, the reviewer is wrong, leave the text and mark the finding "disputed" with the source line that proves it.

Do not edit \`site/docs-source-map.json\`, the tests of other features, the build script, the skill, or any other feature's files.

If you changed the deck, rebuild from ${wt(f)}/site with \`SIZZLE_PLUGIN_DIR=${SIZZLE} bun scripts/build-reel.ts ${f.id}\` (if the build stops on a missing tool or a voice file checksum, return status "blocked"). Then run the scripted checks from step 6 of the skill; they must pass. Restore any changed \`bun.lock\`. Commit with one signed commit, staging files by name: \`git commit -S -m "docs(site): resolve the open review findings on the ${f.id} help" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
Claude-Session: ${SESSION}"\`. Do not push.

Return, for every finding, whether you fixed or disputed it, the new text, and the source reference you relied on.`

const verifyPrompt = (f, findings, fix) => `You are checking a targeted correction to the help for the \`${f.id}\` feature. You are not doing a fresh review of the whole thing.
${common(f)}
This is read-only for you: do not edit, commit, build or push. The correction is the latest commit: read \`git -C ${wt(f)} show HEAD -- site/src/content/docs site/reels admin/src/coding\` (skip built HTML and audio).

These findings were open before the correction:
${JSON.stringify(findings, null, 2)}

The author reports this for each:
${JSON.stringify(fix.perFinding, null, 2)}

Do two things, and only these two:
1. For each finding, open the cited source lines and decide whether the text as it now stands is accurate. For a "disputed" finding, decide whether the author's source reference really shows the original text was right. Mark each resolved or not, with one sentence why.
2. Read only the lines this commit added or changed. If any of those new lines states something the source contradicts or does not support, list it under newProblemsInThisEdit with the source reference. Do not report problems in text this commit did not touch, and do not report style preferences.

\`allResolved\` is true only if every finding is resolved and newProblemsInThisEdit is empty.`

log(`${features.length} feature(s): ${features.map(f => f.id).join(', ')}`)

const results = await pipeline(
  features,
  async (f, _orig, i) => {
    const author = await agent(authorPrompt(f, i), { label: `author:${f.id}`, phase: 'Author', schema: AUTHOR_SCHEMA })
    if (!author) throw new Error(`author agent for ${f.id} returned nothing`)
    return { f, author }
  },
  async (prev) => {
    const { f, author } = prev
    if (author.status === 'blocked') return { ...prev, review: null, rounds: 0 }
    const review = await agent(reviewPrompt(f), { label: `review:${f.id}`, phase: 'Review', schema: REVIEW_SCHEMA })
    if (!review) throw new Error(`review agent for ${f.id} returned nothing`)
    return { ...prev, review, rounds: 1 }
  },
  async (prev) => {
    const { f, review } = prev
    if (!review || review.verdict === 'clean') return prev
    log(`${f.id}: flagged with ${review.findings.length} finding(s); one fix round`)
    const fixed = await agent(fixPrompt(f, review), { label: `fix:${f.id}`, phase: 'Fix', schema: AUTHOR_SCHEMA })
    const second = await agent(reviewPrompt(f), { label: `re-review:${f.id}`, phase: 'Fix', schema: REVIEW_SCHEMA })
    if (!second) return { ...prev, fix: fixed, rounds: 1 }
    const author = fixed && fixed.status === 'done'
      ? { ...prev.author, ...fixed, sourcesRead: [...new Set([...(prev.author.sourcesRead || []), ...(fixed.sourcesRead || [])])] }
      : prev.author
    if (second.verdict === 'clean') return { ...prev, author, fix: fixed, firstReview: review, review: second, rounds: 2 }
    log(`${f.id}: still flagged after one fix (${second.findings.length} finding(s)); final targeted correction`)
    const fixed2 = await agent(targetedFixPrompt(f, second.findings), { label: `fix2:${f.id}`, phase: 'Fix', schema: TFIX_SCHEMA })
    let finalReview = second
    if (fixed2 && fixed2.status === 'done') {
      const verify = await agent(verifyPrompt(f, second.findings, fixed2), { label: `verify:${f.id}`, phase: 'Fix', schema: VERIFY_SCHEMA })
      if (verify) {
        const remaining = [
          ...verify.perFinding.filter(p => !p.resolved).map(p => ({ where: p.where, text: '(see finding)', sourceSays: p.why || '', severity: 'misleading' })),
          ...verify.newProblemsInThisEdit.map(p => ({ ...p, severity: 'misleading' })),
        ]
        finalReview = { verdict: verify.allResolved ? 'clean' : 'flagged', claimsChecked: second.claimsChecked, findings: remaining }
      }
    }
    return { ...prev, author, fix: fixed, firstReview: review, review: finalReview, rounds: 3 }
  },
  async (prev) => {
    const { f, author, review, rounds } = prev
    if (author.status === 'blocked' || !review) return { ...prev, ship: null }
    const ship = await agent(shipPrompt(f, author, review, rounds), { label: `ship:${f.id}`, phase: 'Ship', schema: SHIP_SCHEMA, effort: 'low' })
    return { ...prev, ship }
  },
)

return results.map((r, i) => {
  if (!r) return { id: features[i].id, outcome: 'agent failed; nothing shipped' }
  return {
    id: r.f.id,
    outcome: r.author.status === 'blocked' ? `blocked: ${r.author.blockedReason || 'no reason given'}`
      : !r.ship ? 'not shipped'
      : r.ship.status !== 'opened' ? `ship failed: ${r.ship.failedReason || ''}`
      : r.review.verdict === 'clean' ? 'pull request opened, review clean' : 'DRAFT pull request, needs a human',
    pr: r.ship && r.ship.prUrl,
    tooltip: r.author.tooltip,
    reelSeconds: r.author.reelSeconds,
    slides: r.author.slides,
    checks: r.author.checks,
    reviewRounds: r.rounds,
    claimsChecked: r.review && r.review.claimsChecked,
    firstRoundFindings: (r.firstReview || r.review || { findings: [] }).findings,
    openFindings: r.review && r.review.verdict === 'flagged' ? r.review.findings : [],
    sourceMapAdditions: ((r.author.notes || '').match(/source map:[^\n]*/gi) || []),
    authorNotes: r.author.notes,
    fixNotes: r.fix && r.fix.notes,
  }
})
