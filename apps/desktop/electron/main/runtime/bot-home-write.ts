import { BOT_HOME_TOOL_NAMES } from "@minih-agent/agent-runtime";
import type { AgentEventEnvelope } from "@minih-agent/shared";

/**
 * What Main does when a bot writes its own home through a tool call (ADR
 * bot-home-items-waits §2.3 and §5).
 *
 * A home has two writers: the person, through IPC, and the bot, through
 * `BotSoul` / `BotMemory`. The IPC path already announces its writes. Without
 * this module the bot's own writes announce nothing, and two things go wrong:
 *
 * - the next turn would report the bot's own change back to it as "someone
 *   changed your MEMORY.md outside this chat";
 * - the memory panel would keep showing the copy it read before the write.
 *
 * So a successful home-tool result re-reads the folder once, records it as
 * already known, and emits `botHomeChanged` — the same event the IPC path emits,
 * because the panel's job is identical either way.
 *
 * Everything here is injected. This is a leaf: it must not reach into Main's
 * locals, and a test must be able to drive it with a fake host.
 */
export type BotHomeWriteDeps = {
  /** The per-process state that remembers what each chat last saw. */
  state: {
    rememberOwnWrite: (
      sessionId: string,
      home: { memory?: string; topics?: Map<string, string> },
    ) => void;
  };
  /** `botHome.read`, through whichever host is up now. */
  read: (botSessionId: string) => Promise<{
    memory: string;
    topics: Array<{ name: string; hash?: string; lines?: number }>;
  }>;
  /** Tell the renderer, so a mounted memory panel re-reads. */
  announce: (event: { botSessionId: string }) => void;
  /** A failed re-read is not worth a turn; it is worth one log line. */
  log: (message: string, data?: unknown) => void;
};

/**
 * Handle one finished tool call, or do nothing.
 *
 * Only a successful `BotSoul` / `BotMemory` result counts: a refused write
 * changed nothing, and a `Bash` call is not a home write at all. The check is on
 * the tool name this module declares support for, so a tool added later is
 * simply not handled until it is named here.
 */
export async function handleBotHomeWrite(
  deps: BotHomeWriteDeps,
  envelope: AgentEventEnvelope,
  toolName: string | undefined,
  isError: boolean | undefined,
): Promise<void> {
  if (!toolName || !(BOT_HOME_TOOL_NAMES as readonly string[]).includes(toolName)) return;
  if (isError === true) return;
  const sessionId = envelope.sessionId;
  try {
    const snapshot = await deps.read(sessionId);
    const topics = new Map<string, string>();
    for (const topic of snapshot.topics ?? []) {
      topics.set(topic.name, topic.hash ?? `${topic.name}:${topic.lines ?? 0}`);
    }
    // Record before announcing: a panel that re-reads immediately must not race
    // the state update and see the write reported as somebody else's.
    deps.state.rememberOwnWrite(sessionId, { memory: snapshot.memory, topics });
    deps.announce({ botSessionId: sessionId });
  } catch (error) {
    deps.log("bot home re-read after a tool write failed", {
      sessionId,
      toolName,
      error: String(error),
    });
  }
}
