import { createHash } from "node:crypto";
import {
  BOT_RULES_VERSION,
  botHomeIdentity,
  buildBotHomePreamble,
  loadedBotMemory,
} from "./bot-home-preamble.js";
import { botHomeTurnBriefing } from "./bot-home-briefing.js";

/**
 * What Main remembers about each bot's home **in memory**, and the two reads a
 * turn needs from it (ADR bot-home-items-waits §2.2–2.5).
 *
 * The state here is deliberately process-local: it answers "what did this
 * conversation last see?" and nothing else. A restart therefore forgets it, and
 * the next turn receives the whole MEMORY.md once — which is the correct
 * behaviour and the reason nothing is persisted.
 *
 * A bot's own writes update the known hashes as they happen, so a change the bot
 * made itself is never reported back to it as news.
 */

/** One bot's known home state, as this process last saw it. */
type KnownHome = {
  memoryHash: string;
  /** The loaded memory text itself: the diff is computed against what the model saw. */
  memory: string;
  topics: Map<string, string>;
  rulesVersion: number;
};

/** A home as read from the host, and the launch a turn is built from. */
export type BotHomeSnapshot = {
  /** SOUL.md, MEMORY.md, the hashes and the topic fingerprints. */
  soul: string;
  memory: string;
  soulHash: string;
  memoryHash: string;
  topics: Array<{ name: string; hash?: string; lines?: number }>;
};

/** The launch-side half: what the runtime receives as its standing context. */
export type BotHomeLaunch = {
  prompt: string;
  identity: string;
  /** Whether the owner switched shell access on for this Home Chat. */
  shellAllowed: boolean;
};

export type BotHomeState = {
  /**
   * The launch a turn starts with, or the reason it cannot start at all.
   *
   * A failed read is a refusal rather than "no preamble": running a bot without
   * its SOUL.md would be a stranger answering under its name, which is the same
   * failure the missing-definition rule already refuses.
   */
  launchFor: (
    sessionId: string,
    name: string,
    definitionName?: string,
    shellAllowed?: boolean,
  ) => Promise<BotHomeLaunch>;
  /**
   * The brief this turn needs, or `undefined` when there is none.
   *
   * The snapshot is the same read the launch used, so a turn never pays for two
   * host round trips to learn the same thing.
   */
  briefingFor: (
    sessionId: string,
    options: { firstRun: boolean; snapshot: BotHomeSnapshot },
  ) => string | undefined;
  /**
   * Record what a write just left behind, so the bot's own change is not reported
   * to it on its next turn.
   */
  rememberOwnWrite: (sessionId: string, home: { memory?: string; topics?: Map<string, string> }) => void;
  /**
   * Record that a turn carried the first-run rules, and answer whether the stamp
   * still has to be written.
   *
   * Called when a turn settles: the stamp is what ends a first run, and it is
   * written *after* the turn rather than before, so a turn that fell over did not
   * silently end the greeting. `true` is answered once per session.
   */
  takeFirstRunCompleted: (sessionId: string) => boolean;
  /**
   * Whether a session still owes its `firstRunAt` write, without clearing it.
   *
   * An older employee's stamp is decided on its first launch and written by the
   * settlement hook, so the two halves agree on one writer.
   */
  owesFirstRunStamp: (sessionId: string) => boolean;
  /**
   * The stamp is written at turn settlement. This lets a caller that found old
   * history say so now, so the settlement hook knows it owes the write.
   */
  markFirstRunStamped: (sessionId: string) => void;
  /** Forget everything about a session, e.g. when its bot is dismissed. */
  forget: (sessionId: string) => void;
  /** Hashes a turn's briefing and launch compare against. */
  fingerprint: (text: string) => string;
};

function topicMap(snapshot: BotHomeSnapshot): Map<string, string> {
  const topics = new Map<string, string>();
  for (const topic of snapshot.topics ?? []) {
    topics.set(topic.name, topic.hash ?? `${topic.name}:${topic.lines ?? 0}`);
  }
  return topics;
}

/**
 * Create the per-process home state.
 *
 * `readHome` and `ensureHome` are the host calls, injected rather than imported so
 * this module has no dependency on the IPC layer and can be tested with a plain
 * fake.
 */
export function createBotHomeState(deps: {
  ensure: (botSessionId: string) => Promise<void>;
  read: (botSessionId: string) => Promise<BotHomeSnapshot>;
}): BotHomeState {
  const known = new Map<string, KnownHome>();
  /** Sessions whose last turn carried the first-run rules and still owe a stamp. */
  const firstRunTurns = new Set<string>();

  /**
   * The launch for one bot: `ensure` first, then read, then compose.
   *
   * `ensure` is idempotent on the host, which is what lets an older employee be
   * given a home lazily on its first launch without a migration step.
   */
  const launchFor = async (
    sessionId: string,
    name: string,
    definitionName?: string,
    shellAllowed = false,
  ): Promise<BotHomeLaunch> => {
    await deps.ensure(sessionId);
    const snapshot = await deps.read(sessionId);
    const known = knownHome(sessionId, snapshot);
    return {
      prompt: buildBotHomePreamble({
        name,
        soul: snapshot.soul,
        memory: snapshot.memory,
        rulesVersion: BOT_RULES_VERSION,
      }),
      // The shell switch is part of the identity: turning it on changes both the
      // catalog and the prompt, so a warm runtime built without it must not serve
      // the next turn.
      identity: `${
        botHomeIdentity({
          rulesVersion: BOT_RULES_VERSION,
          soulHash: snapshot.soulHash,
          memoryHash: snapshot.memoryHash,
          name,
          definitionName,
        })
      }\nshell:${shellAllowed ? "on" : "off"}`,
      shellAllowed,
    };
  };

  /**
   * The known state for a session, from a fresh read.
   *
   * A session this process has never seen starts with `null` knowledge on the
   * first turn: it must be told the whole MEMORY.md once, because it did not see
   * whatever earlier turns did.
   */
  const knownHome = (sessionId: string, snapshot: BotHomeSnapshot): KnownHome => {
    const previous = known.get(sessionId);
    const rulesVersion = previous?.rulesVersion ?? BOT_RULES_VERSION;
    const next: KnownHome = {
      memoryHash: fingerprint(snapshot.memory),
      memory: snapshot.memory,
      topics: topicMap(snapshot),
      rulesVersion,
    };
    known.set(sessionId, next);
    // A session this process has not seen knows nothing: an empty memory and an
    // empty topic set make the next brief carry the whole file once.
    return previous ?? { ...next, memory: "", memoryHash: "", topics: new Map() };
  };

  return {
    launchFor,
    briefingFor: (sessionId, options) => {
      const state = known.get(sessionId);
      const briefing = botHomeTurnBriefing({
        // `null` is "this chat knows nothing", which is the first turn of a
        // process and an unknown session alike: both get the whole file once.
        knownMemory: state ? state.memory : null,
        memory: options.snapshot.memory,
        knownTopics: state ? state.topics : null,
        topics: topicMap(options.snapshot),
        heldRulesVersion: state ? state.rulesVersion : null,
        firstRun: options.firstRun,
      });
      // Once a turn has carried its brief, the chat has seen this much: the same
      // change is not announced again on the next turn.
      const next = known.get(sessionId);
      if (next) {
        next.memory = options.snapshot.memory;
        next.memoryHash = fingerprint(options.snapshot.memory);
        next.topics = topicMap(options.snapshot);
      }
      // A turn that carried the first-run rules owes the stamp once it settles.
      if (options.firstRun) firstRunTurns.add(sessionId);
      return briefing ?? undefined;
    },
    rememberOwnWrite: (sessionId, home) => {
      const next = known.get(sessionId);
      if (!next) return;
      if (home.memory !== undefined) {
        next.memory = home.memory;
        next.memoryHash = fingerprint(home.memory);
      }
      if (home.topics) next.topics = home.topics;
    },
    takeFirstRunCompleted: (sessionId) => firstRunTurns.delete(sessionId),
    markFirstRunStamped: (sessionId) => firstRunTurns.add(sessionId),
    owesFirstRunStamp: (sessionId) => firstRunTurns.has(sessionId),
    forget: (sessionId) => {
      known.delete(sessionId);
      firstRunTurns.delete(sessionId);
    },
    fingerprint,
  };
}

/** The one fingerprint function both this module and the host agree on. */
export function fingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The loaded MEMORY.md lines, for a caller that needs the count a turn carries. */
export function loadedMemoryLines(memory: string): number {
  return loadedBotMemory(memory).lines.length;
}
