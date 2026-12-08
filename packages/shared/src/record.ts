/**
 * One reading of "an object shaped like a record".
 *
 * [INPUT]: an `unknown` value off a wire, out of a JSON file, or out of a store.
 * [OUTPUT]: `isRecord` (a type guard) and `asRecord` (the same test, returning the
 *   value or `null`).
 * [POS]: the only place that predicate is spelled. Thirty-two modules carried
 *   their own copy and they had quietly drifted into four spellings — `!!value`,
 *   `Boolean(value)` and `!!value` decide the same thing about a non-null object,
 *   so the copies looked interchangeable while one of them also accepted an array.
 *
 * A predicate that accepts an array is *not* this one: `packages/agent-runtime`'s
 * tool-call de-dupe and the main process's remote-event bridge both look at
 * `Object` values without excluding arrays, and they keep their own definition
 * with a recorded reason.
 */

/**
 * Whether `value` is a non-null object that is not an array.
 *
 * An array is refused on purpose: every caller reads named fields off the result,
 * and an array has none of them.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `value` when it is a record, `null` otherwise.
 *
 * The shape a caller needs when a missing field is not an error: `const config =
 * asRecord(raw); if (!config) return defaults;`.
 */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}
