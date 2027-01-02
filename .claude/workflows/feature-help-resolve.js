export const meta = {
  name: 'feature-help-resolve',
  description: 'For each draft help pull request: fix the findings still open, verify only those fixes, then mark the pull request ready',
  phases: [
    { title: 'Fix', detail: 'correct the open findings against the source' },
    { title: 'Verify', detail: 'confirm each finding is resolved and the edit introduced nothing new' },
    { title: 'Publish', detail: 'push and mark ready, or leave as a draft with what remains' },
  ],
}

const REPO = args.repo
const SIZZLE = args.sizzleDir
const SESSION = args.session
const WORKTREES = args.worktreeRoot
const wt = id => `${WORKTREES}/shipwright-help-${id}`
const branch = id => `docs/help-${id}-reel`

const FIX_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['done', 'blocked'] },
    commit: { type: 'string' },
    perFinding: { type: 'array', items: { type: 'object', properties: { where: { type: 'string' }, action: { type: 'string', enum: ['fixed', 'disputed'] }, newText: { type: 'string' }, sourceRef: { type: 'string' }, reason: { type: 'string' } }, required: ['where', 'action'] } },
    reelSeconds: { type: 'number' },
    checks: { type: 'string' },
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
const PUB_SCHEMA = {
  type: 'object',
  properties: { status: { type: 'string', enum: ['ready', 'left-draft', 'failed'] }, note: { type: 'string' } },
  required: ['status'],
}

const fixPrompt = it => `An independent reviewer left findings open on the help for the \`${it.id}\` feature. Resolve them. This is the last pass, so be exact.

Your worktree: ${wt(it.id)} on branch \`${branch(it.id)}\` (already holds the work; use absolute paths). First read ${wt(it.id)}/.claude/skills/feature-help/SKILL.md.

Open findings, as JSON:
${JSON.stringify(it.findings, null, 2)}

For each finding, open the source the reviewer cites and read the lines yourself.
- If the reviewer is right, change the text so it states exactly what the source supports, including the condition the reviewer says is missing. Prefer the smallest wording change that makes the statement true: add the condition, or drop the unsupported clause. Do not add new claims while fixing, and do not rewrite sentences that were not flagged.
- Keep the tooltip, the docs entry and the reel consistent: if the same wording appears in more than one of them, fix all of them.
- If, after reading the source, the reviewer is wrong, leave the text and mark the finding "disputed" with the source line that proves it.
- The docs entry's first paragraph must stay word for word identical to the tooltip.

Do not edit \`site/docs-source-map.json\`, the tests, the build script, the skill, or any other feature's files.

If you changed the deck, rebuild from ${wt(it.id)}/site with \`SIZZLE_PLUGIN_DIR=${SIZZLE} bun scripts/build-reel.ts ${it.id}\` (if the build stops on a missing tool or a voice file checksum, return status "blocked"). Then from the worktree run \`bun test scripts/reels.unit.test.ts scripts/system-crons-docs.unit.test.ts scripts/loop-cron-docs.unit.test.ts site/scripts\` and \`bunx biome lint . --diagnostic-level=error\`; both must pass. Restore any changed \`bun.lock\`.

Commit with one signed commit, staging files by name: \`git commit -S -m "docs(site): resolve the open review findings on the ${it.id} help" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
Claude-Session: ${SESSION}"\`. Do not push.

Return, for every finding, whether you fixed or disputed it, the new text, and the source reference you relied on.`

const verifyPrompt = (it, fix) => `You are checking a targeted correction to the help for the \`${it.id}\` feature. You are not doing a fresh review of the whole thing.

Worktree: ${wt(it.id)} (read-only for you: do not edit, commit, build or push). The correction is the latest commit: see \`git -C ${wt(it.id)} show --stat HEAD\` and read \`git -C ${wt(it.id)} show HEAD -- site/src/content/docs site/reels admin/src/coding\` (skip built HTML and audio).

These findings were open before the correction:
${JSON.stringify(it.findings, null, 2)}

The author reports this for each:
${JSON.stringify(fix.perFinding, null, 2)}

Do two things, and only these two:
1. For each finding, open the cited source lines and decide whether the text as it now stands is accurate. For a "disputed" finding, decide whether the author's source reference really shows the original text was right. Mark each resolved or not, with one sentence why.
2. Read only the lines this commit added or changed. If any of those new lines states something the source contradicts or does not support, list it under newProblemsInThisEdit with the source reference. Do not report problems in text this commit did not touch, and do not report style preferences.

\`allResolved\` is true only if every finding is resolved and newProblemsInThisEdit is empty.`

const publishPrompt = (it, fix, verify) => {
  const ok = verify.allResolved
  const remaining = [
    ...verify.perFinding.filter(p => !p.resolved).map(p => ({ where: p.where, why: p.why })),
    ...verify.newProblemsInThisEdit,
  ]
  return `Publish a correction to pull request #${it.pr} in app-vitals/shipwright. Do not change any content.

Worktree: ${wt(it.id)}, branch \`${branch(it.id)}\`.
1. Run \`gh pr view ${it.pr} --repo app-vitals/shipwright --json state -q .state\`. If it is not OPEN, return status "failed" with that state and stop: never push to a merged or closed pull request.
2. Confirm \`git -C ${wt(it.id)} status --short\` is clean apart from lockfiles (restore those), then \`git -C ${wt(it.id)} push origin ${branch(it.id)}\`.
3. Fetch the current body with \`gh pr view ${it.pr} --repo app-vitals/shipwright --json body -q .body\`. Replace the whole "## Needs a human" section (from that heading up to, but not including, the line that starts with "🤖 Generated") with the block below, keep everything else exactly as it is, write the result to a temp file and apply it with \`gh pr edit ${it.pr} --repo app-vitals/shipwright --body-file <file>\`. The body must not contain any path under /Users.

${ok
  ? `**Resolved after review:** the ${it.findings.length} finding(s) left open by the claims review were corrected against the source and each correction was verified independently.`
  : `## Needs a human\n\nThese points were still open after the final correction pass:\n${JSON.stringify(remaining, null, 2)}`}

4. ${ok ? `Mark it ready: \`gh pr ready ${it.pr} --repo app-vitals/shipwright\`. Return status "ready".` : `Leave it as a draft. Return status "left-draft" with a one-line note.`}`
}

const results = await pipeline(
  args.items,
  async (it) => {
    const fix = await agent(fixPrompt(it), { label: `fix:${it.id}`, phase: 'Fix', schema: FIX_SCHEMA })
    if (!fix) throw new Error(`fix agent for ${it.id} returned nothing`)
    return { it, fix }
  },
  async (prev) => {
    if (prev.fix.status !== 'done') return { ...prev, verify: null }
    const verify = await agent(verifyPrompt(prev.it, prev.fix), { label: `verify:${prev.it.id}`, phase: 'Verify', schema: VERIFY_SCHEMA })
    return { ...prev, verify }
  },
  async (prev) => {
    if (!prev.verify) return { ...prev, pub: null }
    const pub = await agent(publishPrompt(prev.it, prev.fix, prev.verify), { label: `publish:${prev.it.id}`, phase: 'Publish', schema: PUB_SCHEMA, effort: 'low' })
    return { ...prev, pub }
  },
)

return results.map((r, i) => r ? {
  id: r.it.id,
  pr: r.it.pr,
  outcome: !r.verify ? `fix ${r.fix.status}` : !r.pub ? 'not published' : r.pub.status,
  note: r.pub && r.pub.note,
  fixes: r.fix.perFinding,
  verify: r.verify && { allResolved: r.verify.allResolved, unresolved: r.verify.perFinding.filter(p => !p.resolved), newProblems: r.verify.newProblemsInThisEdit },
  reelSeconds: r.fix.reelSeconds,
} : { id: args.items[i].id, outcome: 'agent failed' })
