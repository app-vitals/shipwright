/**
 * task-store/src/system-cron-schedule.ts
 * Syntax validation for a system cron's 5-field schedule: the grammar the
 * admin scheduler (admin/src/coding/system-cron-schedule.ts parseCronSchedule)
 * evaluates, so the service rejects exactly what the scheduler could not run.
 * Kept in step with the admin parser by system-cron-schedule-parity.unit.test.ts.
 *
 *   minute 0-59 · hour 0-23 · day-of-month 1-31 · month 1-12 (JAN-DEC) ·
 *   day-of-week 0-7 (SUN-SAT). Each field is a comma list of `*`, `n`,
 *   `a-b`, optionally `/step`.
 */

const MONTH_NAMES = [
  "JAN",
  "FEB",
  "MAR",
  "APR",
  "MAY",
  "JUN",
  "JUL",
  "AUG",
  "SEP",
  "OCT",
  "NOV",
  "DEC",
];
const DAY_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

interface FieldDef {
  name: string;
  min: number;
  max: number;
  /** Name → value, for month and day-of-week. */
  names?: readonly string[];
  namesOffset?: number;
}

const FIELDS: readonly FieldDef[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTH_NAMES, namesOffset: 1 },
  { name: "day-of-week", min: 0, max: 7, names: DAY_NAMES, namesOffset: 0 },
];

function parseValue(raw: string, field: FieldDef): number {
  const upper = raw.toUpperCase();
  const named = field.names?.indexOf(upper) ?? -1;
  if (named >= 0) return named + (field.namesOffset ?? 0);
  if (!/^\d+$/.test(raw)) {
    throw new Error(`invalid ${field.name} value '${raw}'`);
  }
  const n = Number(raw);
  if (n < field.min || n > field.max) {
    throw new Error(
      `${field.name} value ${n} out of range ${field.min}-${field.max}`,
    );
  }
  return n;
}

function parseField(raw: string, field: FieldDef): Set<number> {
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    const [range, stepRaw, ...rest] = part.split("/");
    if (rest.length > 0 || range === "") {
      throw new Error(`invalid ${field.name} '${part}'`);
    }
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw) || Number(stepRaw) === 0) {
        throw new Error(`invalid ${field.name} step '${stepRaw}'`);
      }
      step = Number(stepRaw);
    }
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = field.min;
      hi = field.max;
    } else if (range.includes("-")) {
      const [a, b, ...more] = range.split("-");
      if (more.length > 0) throw new Error(`invalid ${field.name} '${part}'`);
      lo = parseValue(a, field);
      hi = parseValue(b, field);
      if (lo > hi) throw new Error(`invalid ${field.name} range '${range}'`);
    } else {
      lo = parseValue(range, field);
      hi = stepRaw === undefined ? lo : field.max;
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** Throws a descriptive Error when `expr` is not a valid 5-field cron expression. */
export function assertValidCronSchedule(expr: string): void {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5 || parts[0] === "") {
    throw new Error(`schedule '${expr}' must have exactly 5 fields`);
  }
  parts.forEach((p, i) => {
    parseField(p, FIELDS[i]);
  });
}
