import { GREETING_TURN_TEXT } from "./bot-home-briefing.js";

/**
 * The turn a brand-new bot's Home Chat starts with, so opening it is not opening
 * an empty box (ADR bot-home-items-waits §2.5).
 *
 * Two things make this turn different from every other one, and both are the
 * reason it is a function of its own rather than a prompt sent through the
 * ordinary path:
 *
 * - **No user message is stored.** The person has not said anything yet; a
 *   greeting filed as their words would be a sentence they never wrote, and it
 *   would also break the transcript's own "has the owner spoken?" test that the
 *   first run is decided by.
 * - **No first-run stamp is written.** The rules ride on this turn as its brief,
 *   and they keep arriving until the owner's first message has been handled.
 *
 * The greeting is best effort: a failure means the person sees an empty chat and
 * types, which is a smaller failure than a created bot that reports an error and
 * exists anyway.
 */

export type BotGreetingDeps = {
  /** `settings.get` then `session.get`, as the ordinary send path does. */
  host: {
    call: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
  };
  sidecar: {
    call: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
  };
  resolveLaunch: (
    sessionId: string,
    session: Record<string, unknown>,
    settings: Record<string, unknown>,
  ) => Promise<{
    providerId?: string;
    modelId?: string;
    sidecarParams: Record<string, unknown>;
  }>;
  /** Opens the durable turn row the approval identity is bound to. */
  beginTurn: (input: {
    sessionId: string;
    providerId?: string;
    modelId?: string;
  }) => Promise<string>;
  /** Marks the turn as this session's active one while it runs. */
  recordTurnStart: (sessionId: string, turnId: string) => void;
  /**
   * Records that nobody typed this turn's words.
   *
   * A greeting is Main's own; a dispatch from inside it must not assume the owner
   * approved anything, and this is what tells the host so.
   */
  recordTurnOrigin: (sessionId: string, turnId: string, origin: "host") => void;
  log: (message: string, data?: unknown) => void;
};

/**
 * Start the greeting turn, or answer why it could not start.
 *
 * The returned value is what a test asserts against and what the caller logs; it
 * is never shown to the person, because a bot that says nothing is still a bot
 * they can talk to.
 */
export async function startBotGreetingTurn(
  deps: BotGreetingDeps,
  sessionId: string,
): Promise<{ started: true } | { started: false; reason: string }> {
  try {
    const [settings, detail] = await Promise.all([
      deps.host.call<Record<string, unknown>>("settings.get"),
      deps.host.call<{ session?: Record<string, unknown> | null }>("session.get", {
        id: sessionId,
        messageLimit: 1,
      }),
    ]);
    const session = detail.session;
    if (!session) return { started: false, reason: "session not found" };
    // A bot that already has history is not new, whatever its profile says: the
    // greeting belongs to a chat nobody has spoken in.
    const messages = Array.isArray(session.messages) ? session.messages : [];
    if (messages.length > 0) return { started: false, reason: "session already has history" };
    const launch = await deps.resolveLaunch(sessionId, session, settings ?? {});
    const turnId = await deps.beginTurn({
      sessionId,
      providerId: launch.providerId,
      modelId: launch.modelId,
    });
    if (!turnId) return { started: false, reason: "no turn" };
    deps.recordTurnStart(sessionId, turnId);
    deps.recordTurnOrigin(sessionId, turnId, "host");
    const accepted = await deps.sidecar.call<{ accepted?: boolean }>("agent.prompt", {
      ...launch.sidecarParams,
      turnId,
      // The text the model answers is the brief itself. It is not a user row —
      // the person has written nothing, and a row under their name would also
      // make the transcript's own "has the owner spoken?" answer wrong.
      content: GREETING_TURN_TEXT,
      turnBriefing: GREETING_TURN_TEXT,
      attachments: [],
    });
    if (accepted?.accepted !== true) return { started: false, reason: "prompt not accepted" };
    return { started: true };
  } catch (error) {
    deps.log("bot greeting turn failed", String(error));
    return { started: false, reason: String(error) };
  }
}
