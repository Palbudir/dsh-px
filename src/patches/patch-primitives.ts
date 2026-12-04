import { createHash } from 'node:crypto'

/** Compute a lowercase hex SHA-256 digest of a UTF-8 source string. */
export function sha256Hex(source: string): string {
  return createHash('sha256').update(source).digest('hex')
}

/**
 * Verify that `original` matches the pinned SHA-256 hex digest.
 * Throws `Error(label)` when the digest differs so callers retain exact error contracts.
 */
export function verifySourceSha256(original: string, expectedSha256: string, label: string): void {
  if (sha256Hex(original) !== expectedSha256) {
    throw new Error(label)
  }
}

/**
 * Replace `from` with `to` in `code`, requiring `from` to occur exactly `expectedCount` times.
 * Throws `Error(label)` if the occurrence count does not match.
 */
export function replaceExactCount(
  code: string,
  from: string,
  to: string,
  expectedCount: number,
  label: string
): string {
  if (code.split(from).length !== expectedCount + 1) {
    throw new Error(label)
  }
  return code.replaceAll(from, to)
}

/**
 * Replace `from` with `to` in `code`, requiring `from` to occur exactly once.
 * Throws `Error(label)` if the occurrence count is not 1.
 */
export function replaceExactOnce(code: string, from: string, to: string, label: string): string {
  if (code.split(from).length !== 2) {
    throw new Error(label)
  }
  return code.replace(from, to)
}
