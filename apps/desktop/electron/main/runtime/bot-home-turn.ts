import { normalizeBotProfile, type SessionRole } from "@minih-agent/shared";
import type { HostProcess } from "../host-process";
import { botHomeHost } from "./bot-home-host";
import type { BotHomeState, BotHomeSnapshot } from "./bot-home-state";

/**
 * Everything one Home Chat turn needs to know about its own folder (ADR
 * bot-home-items-waits §2.3–2.5), in one place.
 *
 * `ipc/agent-ipc.ts` is long, and the three questions below are answered in the
 * same order for every bot turn. Keeping them here means the send path reads as
 * "ask the home module what this turn needs" rather than as a second copy of the
 * first-run rules.
 *
 * The ordering rule is the whole reason this is a module and not three inline
 * helpers: whether a turn is a first run is decided **before** that turn's user
 * message is persisted. The message being handled right now is not evidence that
 * a first run already happened, and reading afterwards would make the one turn
 * the rules exist for the one turn that never received them.
 */

export type BotHomeTurnDeps = {
  /** The per-process state that remembers what each chat last saw. */
  state: BotHomeState | undefined;
  /** The host handle that is up now; read per call, never captured. */
  host: () => HostProcess | null;
};

export type BotHomeTurn = {
  /**
   * Whether this bot's first run is still going, read before the turn's user
   * message is stored.
   */
  firstRunBefore: (
    session: { role?: SessionRole | string | null; botProfile?: unknown },
    sessionId: string,
  ) => Promise<boolean>;
  /** The brief this turn needs, or `undefined` when it needs none. */
  briefingFor: (
    sessionId: string,
    firstRun: boolean,
  ) => Promise<string | undefined>;
  /** Whether a session's transcript already holds one of the owner's messages. */
  sessionHasUserTurn: (sessionId: string) => Promise<boolean>;
};

export function createBotHomeTurn(deps: BotHomeTurnDeps): BotHomeTurn {
  const currentHost = () => deps.host();

  const sessionHasUserTurn: BotHomeTurn["sessionHasUserTurn"] = async (sessionId) => {
    const host = currentHost();
    if (!host) return false;
    try {
      // `session.get` answers `{ session }`, and the transcript lives inside it:
      // reading the outer object would answer "no messages" for every session,
      // which is exactly the mistake that makes every bot look new.
      const detail = await host.call<{
        session?: { messages?: Array<{ role?: string }> } | null;
      }>("session.get", { id: sessionId });
      return (detail.session?.messages ?? []).some((message) => message.role === "user");
    } catch {
      // A transcript that cannot be read is not evidence of a first run: the
      // safe answer is "already started", which suppresses the greeting.
      return true;
    }
  };

  return {
    sessionHasUserTurn,
    firstRunBefore: async (session, sessionId) => {
      if (session.role !== "bot") return false;
      const profile = normalizeBotProfile(session.botProfile);
      if (profile?.firstRunAt) return false;
      if (!(await sessionHasUserTurn(sessionId))) return true;
      // An employee hired before `firstRunAt` existed has history and no stamp:
      // history is the answer, and the stamp is backfilled so the next turn does
      // not pay for another transcript read. The write itself is the
      // turn-settlement handler's, which is where every `firstRunAt` goes.
      deps.state?.takeFirstRunCompleted(sessionId);
      deps.state?.markFirstRunStamped(sessionId);
      return false;
    },
    briefingFor: async (sessionId, firstRun) => {
      const state = deps.state;
      const host = currentHost();
      if (!state || !host) return undefined;
      const snapshot = await botHomeHost(() => host).read(sessionId);
      if (!snapshot) return undefined;
      return state.briefingFor(sessionId, { firstRun, snapshot: snapshot as BotHomeSnapshot });
    },
  };
}
