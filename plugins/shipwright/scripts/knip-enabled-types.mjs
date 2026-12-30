/**
 * A knip reporter for knip-candidates.ts, run after knip's own `json` reporter.
 * Prints one line saying which issue types the repo's knip configuration left
 * on: the JSON report is `{"issues":[]}` both for a clean repo and for a repo
 * that turned the check off. Plain JS so it loads in whichever runtime runs knip.
 */
export default ({ report }) => {
  process.stdout.write(`${JSON.stringify({ report })}\n`);
};
