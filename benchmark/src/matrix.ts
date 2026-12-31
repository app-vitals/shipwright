/** The run matrix: which units a run is made of. No I/O. */
import type { UnitKey } from "./record.ts";

export interface Matrix {
  caseIds: string[];
  reviewerIds: string[];
  models: string[];
  repetitions: number;
}

export type Unit = Omit<UnitKey, "runId">;

export function buildUnits({
  caseIds,
  reviewerIds,
  models,
  repetitions,
}: Matrix): Unit[] {
  return caseIds.flatMap((caseId) =>
    reviewerIds.flatMap((reviewerId) =>
      models.flatMap((model) =>
        Array.from({ length: repetitions }, (_, i) => ({
          caseId,
          reviewerId,
          model,
          repetition: i + 1,
        })),
      ),
    ),
  );
}

/** The sample a pilot measures: every reviewer and model once, on one case. */
export function pilotMatrix(matrix: Matrix): Matrix {
  return { ...matrix, caseIds: matrix.caseIds.slice(0, 1), repetitions: 1 };
}

export function unitLimitProblem(units: number, limit: number): string | null {
  if (units <= limit) return null;
  return `the matrix has ${units} units, above the limit of ${limit}; raise it with --max-units ${units}`;
}
