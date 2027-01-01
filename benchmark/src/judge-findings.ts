/**
 * Puts the judge to the findings of a run's records. On a defect case each
 * finding that matches a label by location is judged against that label; on a
 * clean case each finding is judged as a real problem or not. Nothing is
 * counted up here: that is the scorer's work.
 */
import type { Case } from "./format.ts";
import type { Judge, JudgeIdentity, Verdict } from "./judge.ts";
import { type JudgeCache, judgeKey } from "./judge-cache.ts";
import {
  buildJudgePrompt,
  type JudgedText,
  type Question,
  relevantDiff,
  type ShownLabel,
  shownFinding,
  shownLabel,
} from "./judge-prompt.ts";
import { parseContract } from "./launch-response.ts";
import { matchesLocation } from "./match.ts";
import type { UnitRecord } from "./record.ts";
import { outputViolations } from "./review-output.ts";

interface Finding extends JudgedText {
  severity: "critical" | "important" | "suggestion";
  confidence: number;
  category?: string;
}

export interface JudgedFinding
  extends Pick<UnitRecord, "caseId" | "reviewerId" | "model" | "repetition"> {
  /** Its place in the reviewer's answer, from 0. */
  index: number;
  file: string;
  line: number | null;
  title: string;
  severity: Finding["severity"];
  confidence: number;
  category: string | null;
  /** Matches a label of the case by location, whatever the judge says. */
  pointedAtRightPlace: boolean;
  /** Matches by location and the judge confirms the defect. */
  caught: boolean;
  /** Indexes of the case's labels it caught. */
  caughtLabels: number[];
  /** On a clean case, whether the judge rates it not a real problem. */
  falseAlarm: boolean | null;
}

/** One question the judge answered, as a person can check it. */
export interface Decision {
  /** The cache key. */
  key: string;
  question: Question;
  label: ShownLabel | null;
  finding: JudgedText;
  diff: string;
  decision: Verdict;
}

export interface Judged {
  /** To store with the scores. */
  judge: JudgeIdentity;
  /** The exact models the judge's runs reported. */
  reportedModels: string[];
  findings: JudgedFinding[];
  /** Each question once. */
  decisions: Decision[];
}

function findingsOf(record: UnitRecord): Finding[] {
  if (record.status !== "ok") return [];
  const answer = parseContract(record.rawResponse ?? "");
  if (outputViolations(answer).length > 0)
    throw new Error(
      `the record of case ${record.caseId} is marked ok but holds no valid answer`,
    );
  return (answer as { findings: Finding[] }).findings;
}

export async function judgeRecords({
  records,
  cases,
  judge,
  cache,
  diffOf,
}: {
  records: UnitRecord[];
  cases: Case[];
  judge: Judge;
  cache: JudgeCache;
  /** The case's diff, base to head, as the reviewers were given it. */
  diffOf: (testCase: Case) => Promise<string>;
}): Promise<Judged> {
  const diffs = new Map<string, Promise<string>>();
  const decisions = new Map<string, Decision>();
  const reportedModels = new Set<string>();

  const ask = async (
    testCase: Case,
    finding: Finding,
    label: ShownLabel | undefined,
  ): Promise<boolean> => {
    let whole = diffs.get(testCase.id);
    if (!whole) {
      whole = diffOf(testCase);
      diffs.set(testCase.id, whole);
    }
    const file = label?.file ?? finding.file;
    const line = label?.lines.start ?? finding.line;
    const diff = relevantDiff(await whole, file, line);
    const prompt = buildJudgePrompt({ label, finding, diff });
    const key = judgeKey(judge.identity, prompt);
    let answer = cache.get(key);
    if (!answer) {
      answer = await judge.ask(prompt);
      cache.set(key, answer);
    }
    if (answer.reportedModel) reportedModels.add(answer.reportedModel);
    decisions.set(key, {
      key,
      question: label ? "match" : "real-problem",
      label: label ? shownLabel(label) : null,
      finding: shownFinding(finding),
      diff,
      decision: answer.decision,
    });
    return answer.decision === "yes";
  };

  const findings: JudgedFinding[] = [];
  for (const record of records) {
    const testCase = cases.find((c) => c.id === record.caseId);
    if (!testCase)
      throw new Error(`the set holds no case ${record.caseId} of a record`);
    for (const [index, finding] of findingsOf(record).entries()) {
      let pointed = false;
      const caughtLabels: number[] = [];
      for (const [i, label] of (testCase.labels ?? []).entries()) {
        if (!matchesLocation(finding, label)) continue;
        pointed = true;
        if (await ask(testCase, finding, label)) caughtLabels.push(i);
      }
      const { caseId, reviewerId, model, repetition } = record;
      findings.push({
        caseId,
        reviewerId,
        model,
        repetition,
        index,
        file: finding.file,
        line: finding.line,
        title: finding.title,
        severity: finding.severity,
        confidence: finding.confidence,
        category: finding.category ?? null,
        pointedAtRightPlace: pointed,
        caught: caughtLabels.length > 0,
        caughtLabels,
        falseAlarm:
          testCase.kind === "clean"
            ? !(await ask(testCase, finding, undefined))
            : null,
      });
    }
  }
  return {
    judge: judge.identity,
    reportedModels: [...reportedModels].sort(),
    findings,
    decisions: [...decisions.values()],
  };
}
