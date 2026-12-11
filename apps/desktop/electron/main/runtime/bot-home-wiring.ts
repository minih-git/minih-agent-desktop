import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { RuntimeState } from "./context";
import type { BotHomeState } from "./bot-home-state";
import { startBotGreetingTurn } from "./bot-home-greeting";

/**
 * The bot-home wiring Main needs, assembled in one place (ADR
 * bot-home-items-waits §2–§5).
 *
 * `electron/main/index.ts` is the composition root and already long enough that
 * every new inline block makes the next one harder to find. So this module owns
 * the three things Main must do for a bot's home and nothing else:
 *
 * - create the per-process state that remembers what each chat last saw;
 * - stamp `firstRunAt` when the owner's first message has been handled;
 * - start the greeting turn a created bot says hello with.
 *
 * Whatever these functions need — the launch resolution, the durable turn row,
 * the active-turn registry — is passed in, so this module never reaches for the
 * composition root's own locals and cannot drift from them.
 */

export type BotHomeWiringDeps = {
  /** The per-process home state, created where the launch runtime can see it. */
  state: BotHomeState;
  runtimeState: RuntimeState;
  logger: Logger;
  /** Resolves the launch the ordinary send path would use for a turn. */
  resolveLaunch: (
    sessionId: string,
    session: Record<string, unknown>,
    settings: Record<string, unknown>,
  ) => Promise<{
    providerId?: string;
    modelId?: string;
    sidecarParams: Record<string, unknown>;
  }>;
  /** The live registry of active turns, keyed by session id. */
  activeTurns: Map<string, string>;
  /** The coordination record that follows a turn from start to settlement. */
  recordTurnStart: (sessionId: string, turnId: string) => void;
  /** Records who typed a turn's words; a greeting is the host's own. */
  recordTurnOrigin: (sessionId: string, turnId: string, origin: "owner" | "host") => void;
  /** The collaboration settlement hook a bot's turns still go through. */
  settleCollaboration: (sessionId: string, turnId: string) => Promise<void>;
};

export type BotHomeWiring = {
  /** `planRuntime`'s `onTurnSettled`: stamp a finished first run, then settle. */
  onTurnSettled: (sessionId: string, turnId: string) => Promise<void>;
  /** The greeting turn a created bot starts with. */
  startGreeting: (
    sessionId: string,
  ) => Promise<{ started: true } | { started: false; reason: string }>;
};

export function createBotHomeWiring(deps: BotHomeWiringDeps): BotHomeWiring {
  const { runtimeState, logger } = deps;
  const { state } = deps;

  /**
   * Record that a bot's first run is over.
   *
   * A failed write means one more greeting rather than a broken session: the
   * next turn retries it, and the transcript's own history suppresses the rules
   * anyway.
   */
  const stampFirstRun = async (sessionId: string): Promise<void> => {
    const host = runtimeState.host;
    if (!host) return;
    try {
      await host.call("bot.update", {
        sessionId,
        profile: { firstRunAt: new Date().toISOString() },
      });
    } catch (error) {
      logger.app("session", "warn", "bot first-run stamp failed", {
        sessionId,
        data: String(error),
      });
    }
  };

  return {
    onTurnSettled: async (sessionId, turnId) => {
      // The first run ends when the owner's first message has been handled, so
      // the stamp is written here rather than when the turn starts: a turn that
      // fell over leaves it unwritten and the rules arrive again next time.
      if (state.takeFirstRunCompleted(sessionId)) await stampFirstRun(sessionId);
      await deps.settleCollaboration(sessionId, turnId);
    },
    /**
     * The greeting runs in Main because it is not the person's message: the
     * turn has no user row, so nothing the renderer holds can carry it, and a
     * closed window does not decide whether the bot says hello.
     */
    startGreeting: (sessionId: string) =>
      startBotGreetingTurn(
        {
          host: runtimeState.host!,
          sidecar: runtimeState.sidecar!,
          resolveLaunch: deps.resolveLaunch,
          beginTurn: async (input) => {
            const turn = await runtimeState.host!.call<{ turnId?: string }>(
              "session.beginTurn",
              {
                sessionId: input.sessionId,
                ...(input.providerId ? { providerId: input.providerId } : {}),
                ...(input.modelId ? { modelId: input.modelId } : {}),
              },
            );
            const turnId = String(turn?.turnId ?? "").trim();
            if (turnId) deps.activeTurns.set(input.sessionId, turnId);
            return turnId;
          },
          recordTurnStart: (id, turnId) => {
            deps.activeTurns.set(id, turnId);
            deps.recordTurnStart(id, turnId);
          },
          recordTurnOrigin: (id, turnId) => deps.recordTurnOrigin(id, turnId, "host"),
          log: (message, data) =>
            logger.app("session", "warn", message, { data: String(data) }),
        },
        sessionId,
      ),
  };
}
