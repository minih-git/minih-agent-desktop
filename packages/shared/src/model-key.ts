/**
 * The `providerId/modelId` key a stored setting, a session row, and a model
 * picker all use to name one model.
 *
 * The rule is one slash: a model id may itself contain `/` (vendor prefixes,
 * `org/model` slugs), so only the FIRST slash splits, and a key with an empty
 * provider or an empty model id is not a key.
 *
 * No trimming. A stored key is compared with another stored key, so trimming
 * one side would make two different keys compare equal; a caller that has a
 * user-typed value trims it itself, visibly, before calling in here.
 */

/** The two parts of a model key. */
export type ModelKeyParts = { providerId: string; modelId: string };

/** `providerId/modelId`. */
export function formatModelKey(parts: ModelKeyParts): string {
  return `${parts.providerId}/${parts.modelId}`;
}

/** The parts of a model key, or `null` when it is not one. */
export function parseModelKey(key: string): ModelKeyParts | null {
  const slash = key.indexOf("/");
  if (slash <= 0 || slash === key.length - 1) return null;
  return {
    providerId: key.slice(0, slash),
    modelId: key.slice(slash + 1),
  };
}
