/**
 * Narrow an unknown value to a non-null, non-array object record.
 *
 * Matches `typeof value === 'object' && value !== null && !Array.isArray(value)`:
 * accepts plain objects, null-prototype objects, and non-array object instances
 * (such as `Error` objects carrying extra metadata fields); rejects `null`,
 * `undefined`, primitives, functions, and arrays.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Return `value` narrowed to a record when `isRecord(value)` holds, or `null` otherwise.
 */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}
