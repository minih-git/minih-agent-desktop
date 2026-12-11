import type { BotProfile } from "@minih-agent/shared";

/**
 * The one turn-level decision a bot's launch makes about its own folder, written
 * where `session-launch.ts` can call it without a second copy of the rules.
 *
 * Two facts decide the shape:
 *
 * - a bot always reads its home before a turn, and a failed read refuses the
 *   launch instead of running without it;
 * - a definition the bot also carries narrows its tool set further, never
 *   widens it, and its prompt joins the system prompt after the home preamble.
 */

export type BotHomeLaunchPlan =
  | { kind: "none" }
  /** The home could not be read; the turn must not start. */
  | { kind: "refused"; reason: string }
  | { kind: "home"; botHome: { prompt: string; identity: string }; shellAllowed: boolean };

/**
 * Whether the message a bot's shell access adds is part of its standing prompt.
 *
 * `allowShell` is the owner's switch, so the fact that it is on belongs in the
 * prompt exactly like a tool line: the model has to know the tool is there and
 * that its calls are approved one at a time.
 */
export const BOT_SHELL_ALLOWED_NOTE =
  "Shell access is on for this chat because your owner switched it on: `Bash` is available, and every command asks them first. Use it for a read the tools cannot do, not to change a repository — that is a worker's job.";

/**
 * The preamble a bot's launch composes, with the shell line appended when the
 * owner allowed it.
 *
 * Appending here rather than inside the builder keeps the builder a pure function
 * of the three files, which is what the identity is computed from.
 */
export function withShellNote(prompt: string, shellAllowed: boolean): string {
  return shellAllowed ? `${prompt}\n\n${BOT_SHELL_ALLOWED_NOTE}` : prompt;
}

/** Whether the profile's `allowShell` is on; absent means off. */
export function botShellAllowed(profile: BotProfile | null | undefined): boolean {
  return profile?.allowShell === true;
}

/**
 * The identity of a launch, including the shell decision.
 *
 * Turning shell access on has to retire the warm runtime: the tool catalog
 * changes with it, and the prompt gains a paragraph. Leaving it out would let a
 * bot keep answering from a runtime that has no `Bash` after the owner switched
 * it on.
 */
export function botHomeLaunchIdentity(input: {
  identity: string;
  shellAllowed: boolean;
}): string {
  return `${input.identity}\nshell:${input.shellAllowed ? "on" : "off"}`;
}
