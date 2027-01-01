/**
 * Test helper: a GitHub token whose checksum is correct, assembled at runtime so
 * no key-shaped literal sits in the repo.
 */
const ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** `body` is the 30 random characters. */
export function githubToken(body: string, prefix = "ghp"): string {
  if (body.length !== 30) throw new Error("body must be 30 characters");
  let n = Bun.hash.crc32(body);
  let checksum = "";
  for (let i = 0; i < 6; i++) {
    checksum = ALPHABET[n % 62] + checksum;
    n = Math.floor(n / 62);
  }
  return [prefix, "_", body, checksum].join("");
}
