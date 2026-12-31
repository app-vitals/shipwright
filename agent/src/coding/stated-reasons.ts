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
 * A marker: `[<kind>:<step-id>]` followed by whitespace. step-id is non-empty
 * with no whitespace or `]` (e.g. `6.5`, `shipwright:code-reviewer`). Group 1 =
 * kind, group 2 = step. Text is whatever follows, up to the next counting marker.
 */
const MARKER_RE = /\[(missed-step|step-ran):([^\s\]]+)\][ \t]+/g;
const LEADING_WS_RE = /^[ \t]*/;
/** Separators left between an entry's text and the next marker. */
const BOUNDARY_SEPARATORS = "·|,;";

/** Trims whitespace and, before a following marker, trailing separators. */
function cleanText(raw: string, beforeMarker: boolean): string {
  let t = raw.trim();
  if (beforeMarker) {
    while (t !== "" && BOUNDARY_SEPARATORS.includes(t.charAt(t.length - 1))) {
      t = t.slice(0, -1).trim();
    }
  }
  return t;
}

/**
 * Parses one line into segments. Only a line that starts with a marker (leading
 * whitespace allowed) is read. A step-ran marker after a missed-step on the same
 * line does not count; it stays part of that reason's text.
 */
function parseLine(line: string, out: Segment[]): void {
  const lead = LEADING_WS_RE.exec(line)?.[0].length ?? 0;
  const found: {
    kind: MarkerKind;
    step: string;
    start: number;
    end: number;
  }[] = [];
  let sawMissed = false;
  const re = new RegExp(MARKER_RE.source, "g");
  for (let m = re.exec(line); m !== null; m = re.exec(line)) {
    if (found.length === 0 && m.index !== lead) return;
    const kind = m[1] as MarkerKind;
    if (kind === "step-ran" && sawMissed) continue;
    if (kind === "missed-step") sawMissed = true;
    found.push({ kind, step: m[2] ?? "", start: m.index, end: re.lastIndex });
  }
  found.forEach((cur, i) => {
    const next = found[i + 1];
    const text = cleanText(
      line.slice(cur.end, next ? next.start : line.length),
      next !== undefined,
    );
    out.push({ kind: cur.kind, step: cur.step, text });
  });
}

/** Parses the whole message once into ordered segments. Never throws. */
function parseSegments(message: string): Segment[] {
  const out: Segment[] = [];
  for (const line of message.split(/\r?\n/)) parseLine(line, out);
  return out;
}

/** Filters segments by kind; scrub, cap, dedupe by step (first wins), entry cap. */
function collect(
  message: string | null | undefined,
  kind: MarkerKind,
): { step: string; text: string }[] {
  try {
    if (typeof message !== "string" || message === "") return [];
    const out: { step: string; text: string }[] = [];
    const seen = new Set<string>();
    for (const seg of parseSegments(message)) {
      if (out.length >= STATED_REASONS_MAX_ENTRIES) break;
      if (seg.kind !== kind) continue;
      const step = seg.step.slice(0, STATED_REASON_STEP_MAX_LENGTH);
      // Scrub before capping so a secret straddling the cap is masked.
      const text = scrubSecrets(seg.text)
        .trim()
        .slice(0, STATED_REASON_MAX_LENGTH);
      if (step === "" || text === "" || seen.has(step)) continue;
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
