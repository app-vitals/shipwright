import { createHash } from "node:crypto";

export interface HashedFile {
  name: string;
  bytes: Uint8Array;
}

/**
 * A set's content hash over its case files. Each name and content is prefixed
 * with its byte length, so no two lists of files share an input.
 */
export function contentHash(files: HashedFile[]): string {
  const hash = createHash("sha256");
  const sorted = [...files].sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const { name, bytes } of sorted) {
    hash.update(`${Buffer.byteLength(name)}:${name}${bytes.length}:`);
    hash.update(bytes);
  }
  return `sha256:${hash.digest("hex")}`;
}
