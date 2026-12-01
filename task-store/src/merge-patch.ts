/**
 * task-store/src/merge-patch.ts
 *
 * Pure RFC 7396 JSON Merge Patch. Used by TaskService.update() so a PATCH
 * body's `metadata` merges into the stored object instead of replacing it:
 * objects merge recursively, `null` deletes a key, everything else (scalars,
 * arrays) replaces.
 */

export type JsonObject = { [key: string]: unknown };

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isJsonObject(patch)) return patch;
  const result: JsonObject = isJsonObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete result[key];
    } else {
      result[key] = mergePatch(result[key], value);
    }
  }
  return result;
}
