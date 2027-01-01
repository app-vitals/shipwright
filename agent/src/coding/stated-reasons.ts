/**
 * adherence-reasons-6.2 — parses stated-reason markers out of a run's closing
 * message. A run that skipped a required step may say why with
 * `[missed-step:<step-id>] <reason text>`; a run that did a step says so with
 * `[step-ran:<step-id>] <result>`. Several markers may share a line; each
 * entry's text ends at the next marker that counts. Parsing lives in the loop
 * (not the platform marker parser); the result is attached to the gate record
 * (review / dev-task) and to the closing-message event (all four phases).
 * Pure, never throws, never affects a gate outcome.
 */
import { scrubSecrets } from "./check-helpers.ts";

/** KEPT mirror of the task-store caps in task-store/src/gate.ts: the agent image ships only agent/src/coding, so it cannot import task-store. */
export const STATED_REASON_STEP_MAX_LENGTH = 100;
export const STATED_REASON_MAX_LENGTH = 300;
export const STATED_REASONS_MAX_ENTRIES = 20;

export interface StatedReason {
  step: string;
  reason: string;
}

/** `[step-ran:<step-id>] <result>`: a run's own statement that it did a step. */
export interface StepRan {
  step: string;
  result: string;
}

type MarkerKind = "missed-step" | "step-ran";

interface Segment {
  kind: MarkerKind;
  step: string;
  text: string;
}

/**
 * A marker: `[<kind>:<step-id>]` followed by whitespace or the line end, with an
 * optional backtick before it and/or after it (a marker wrapped on its own).
 * step-id is non-empty with no whitespace or `]` (e.g. `6.5`,
 * `shipwright:code-reviewer`). Group 1 = opening tick, group 2 = kind,
 * group 3 = step, group 4 = closing tick.
 */
const MARKER_RE = /(`?)\[(missed-step|step-ran):([^\s\]]+)\](`?)(?=[ \t]|$)/g;
const LEADING_WS_RE = /^[ \t]*/;
/** Whitespace and the separators a run may leave before the next marker. */
const BOUNDARY_CHAR_RE = /[\s·|,;]/;

function trimBoundary(text: string): string {
  let end = text.length;
  while (end > 0 && BOUNDARY_CHAR_RE.test(text.charAt(end - 1))) end--;
  return text.slice(0, end);
}

/**
 * Drops the trailing backtick that closes a wrap. Inline code pairs its ticks,
 * so only an odd count leaves one that belongs to the wrap.
 */
function dropClosingTick(text: string): string {
  const trimmed = text.trimEnd();
  const unpaired = trimmed.split("`").length % 2 === 0;
  return unpaired && trimmed.endsWith("`") ? trimmed.slice(0, -1) : text;
}

/**
 * Splits one line into entries. Only a line that starts with a marker (leading
 * whitespace and an opening backtick allowed) is read. A wrap may cover the
 * whole line, one entry, or the marker alone; its ticks are left out of the
 * text. No step-ran counts after a `[missed-step:` on the line: it stays part of
 * the reason, so a reason never credits a step.
 */
function parseLine(line: string): Segment[] {
  const lead = LEADING_WS_RE.exec(line)?.[0].length ?? 0;
  const end = line.trimEnd().length;
  const wrappedLine = line.charAt(lead) === "`";
  // A closing tick with no opening one is a marker only where it ends a
  // wrapped line; elsewhere it is left as text.
  const all = [...line.matchAll(MARKER_RE)].filter(
    (m) =>
      m[1] === "`" ||
      m[4] === "" ||
      (wrappedLine && m.index + m[0].length === end),
  );
  const first = all[0];
  if (first?.index !== lead) return [];
  const wholeLine = first[1] === "`" && first[4] === "";
  const missedAt = line.indexOf("[missed-step:");
  const counted = all.filter(
    (m) => m[2] !== "step-ran" || missedAt === -1 || m.index < missedAt,
  );
  return counted.map((m, i) => {
    const next = counted[i + 1];
    const raw = line.slice(m.index + m[0].length, next?.index);
    const text = next ? trimBoundary(raw) : raw;
    const wrapped = (m[1] === "`" && m[4] === "") || (wholeLine && !next);
    return {
      kind: m[2] as MarkerKind,
      step: m[3] ?? "",
      text: wrapped ? dropClosingTick(text) : text,
    };
  });
}

/** Entries of one kind: scrub, cap, dedupe by step (first wins). Never throws. */
function collect(
  message: string | null | undefined,
  kind: MarkerKind,
): { step: string; text: string }[] {
  try {
    if (typeof message !== "string" || message === "") return [];
    const out: { step: string; text: string }[] = [];
    const seen = new Set<string>();
    for (const seg of message.split(/\r?\n/).flatMap(parseLine)) {
      if (out.length >= STATED_REASONS_MAX_ENTRIES) break;
      if (seg.kind !== kind) continue;
      const step = seg.step.slice(0, STATED_REASON_STEP_MAX_LENGTH);
      // Scrub before capping so a secret straddling the cap is masked.
      const text = scrubSecrets(seg.text)
        .trim()
        .slice(0, STATED_REASON_MAX_LENGTH);
      if (text === "" || seen.has(step)) continue;
      seen.add(step);
      out.push({ step, text });
    }
    return out;
  } catch {
    return [];
  }
}

export function parseStatedReasons(
  message: string | null | undefined,
): StatedReason[] {
  return collect(message, "missed-step").map((e) => ({
    step: e.step,
    reason: e.text,
  }));
}

/** Parses `[step-ran:<id>] <result>` markers; same caps and scrubbing as reasons. */
export function parseStepsRan(message: string | null | undefined): StepRan[] {
  return collect(message, "step-ran").map((e) => ({
    step: e.step,
    result: e.text,
  }));
}
