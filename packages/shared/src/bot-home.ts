/**
 * A bot's home folder, as a page sees it (ADR bot-home-items-waits §2–§5).
 *
 * The host owns every rule here — the `## Never` guard, the credential refusal,
 * the bounds, the snapshots — so the renderer's types describe what it receives,
 * never what it may do. Two consequences worth naming:
 *
 * - `soulHash` / `memoryHash` are preconditions, not decoration: every
 *   whole-file write sends the hash it read, and a stale one is refused with
 *   `CONFLICT` so a change made in between is never silently discarded;
 * - `byOwner` exists only on this side. A tool call can never set it, and the
 *   contract that keeps that true is that this module is reachable from a
 *   renderer, not from the sidecar.
 */

/** One `memory/<topic>.md` as the panel lists it. */
export type BotHomeTopic = {
  /** The file's name without `.md`. */
  name: string;
  lines: number;
  /** RFC 3339, UTC. */
  modifiedAt: string;
};

/** `botHome.read`: the two files, their hashes and the topic listing. */
export type BotHomeSnapshot = {
  path: string;
  soul: string;
  memory: string;
  soulHash: string;
  memoryHash: string;
  topics: BotHomeTopic[];
};

/** One undo step. `id` is a file name inside `.history`, nothing more. */
export type BotHomeSnapshotEntry = {
  id: string;
  /** The file it restores, relative to the home folder. */
  file: string;
  /** RFC 3339, UTC. */
  at: string;
  bytes: number;
};

export type BotHomeCreated = {
  path: string;
  soul: string;
  memory: string;
};

/** One line of MEMORY.md, split into the date the host stamped and the words. */
export type BotMemoryLine = {
  date: string;
  text: string;
};

/**
 * MEMORY.md split into lines for display.
 *
 * The host stamps `YYYY-MM-DD ` on every line it writes; a line without one is
 * still shown, with an empty date, because a person may have typed it by hand.
 */
export function splitMemoryLines(memory: string): BotMemoryLine[] {
  const lines: BotMemoryLine[] = [];
  for (const raw of memory.split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const match = /^(\d{4}-\d{2}-\d{2})\s+(.*)$/.exec(line);
    lines.push(match ? { date: match[1]!, text: match[2]! } : { date: "", text: line });
  }
  return lines;
}

/** The first line of SOUL.md a header may show: its purpose, not its heading. */
export function soulPurpose(soul: string): string {
  for (const raw of soul.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) continue;
    return line;
  }
  return "";
}

/** Payload of `botHomeChanged`. */
export type BotHomeChangedEvent = {
  botSessionId: string;
  /** The file that changed, relative to the home folder. */
  file?: string;
};
