import type { SubagentDefinition } from "@minih-agent/shared";

/**
 * The value identity of a session's persona, and the JSON helper it is built
 * from (ADR session-create-model-and-role).
 *
 * A warm runtime may serve the next turn only while everything the prompt was
 * built from is unchanged, so the comparison needs one stable string per persona.
 * It lives here rather than inline in `runtime.ts` because it is a pure function
 * of a value, it is used by the reuse check alone, and that file is at its
 * architecture ceiling.
 *
 * `safeJson` is deliberately its own function rather than `JSON.stringify`: a
 * value with a cycle or a `BigInt` must make the comparison say "different"
 * instead of throwing inside a turn.
 */
export function personaFingerprint(
  persona?:
    | { definition: SubagentDefinition; taskSession?: boolean }
    | { missingName: string },
): string {
  if (!persona) return "none";
  if ("missingName" in persona) return `missing:${persona.missingName}`;
  const definition = persona.definition;
  return safeJson({
    name: definition.name,
    tools: definition.tools,
    inheritTools: definition.inheritTools === true,
    prompt: definition.prompt,
    // A definition that began running a task's rules has a wider ceiling than
    // the same definition running an employee container, so the two are not the
    // same warm runtime.
    taskSession: persona.taskSession === true,
  });
}

/** `JSON.stringify` that never throws: an unserializable value is its own text. */
export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
