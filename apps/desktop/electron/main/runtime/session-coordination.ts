import type { BrowserWindow } from "electron";
import {
  addUsage,
  type AgentEventEnvelope,
  type MessageUsage,
} from "@minih-agent/shared";
import {
  shouldCreateTaskNotification as shouldCreateTaskNotificationPolicy,
} from "../notification-policy";

/**
 * Terminal state of one host turn. `aborted` is reserved for a turn the host
 * cancelled; a graceful stop still ends as `completed` (the runtime owns that
 * boundary decision), and `error` covers a failed or interrupted turn.
 */
export type TurnEndReason = "completed" | "aborted" | "error";

/**
 * Who typed the words of a turn. `host` means Main started it — item mail, the
 * greeting, a wake-up — so nothing in the turn was approved by a person.
 */
export type TurnOrigin = "owner" | "host";

/** Payload of the `session:turnEnded` host event. */
export type TurnEndedPayload = {
  sessionId: string;
  turnId: string;
  reason: TurnEndReason;
};

export type TranscriptRewriteLease = {
  commit: () => void;
  rollback: () => AgentEventEnvelope[];
};

export type SessionCoordinationDependencies = {
  activeTurns: Map<string, string>;
  getMainWindow: () => BrowserWindow | null;
  getViewingSessionId: () => string | null;
};

/**
 * The one coordination instance the main process creates. Domain modules take
 * this object rather than its individual functions, so turn identity, the abort
 * lock and the turn records always have exactly one owner and one reader.
 */
export type SessionCoordination = ReturnType<typeof createSessionCoordination>;

export function createSessionCoordination({
  activeTurns,
  getMainWindow,
  getViewingSessionId,
}: SessionCoordinationDependencies) {
  const sessionOperationTails = new Map<string, Promise<void>>();
  const turnSettlements = new Map<string, Set<() => void>>();
  const activeTurnUsages = new Map<string, MessageUsage>();
  /**
   * (sessionId, turnId) -> the in-flight finalization for that turn. Keyed by
   * the composite turn key, not by the session, so a late terminal event for an
   * older turn can never claim or release a newer turn's record.
   */
  const turnFinalizations = new Map<string, Promise<void>>();
  /**
   * (sessionId, turnId) -> the abort decision locked in before the cancel.
   * Short-lived on purpose: the first finalization freezes the reason and the
   * turn's teardown clears the lock, so no history and no eviction rule is
   * needed. A later terminal event for the same turn cannot restate it because
   * the frozen record already owns the turn.
   */
  const pendingAbortReasons = new Map<string, TurnEndReason>();
  /** Turn identities remain until a transcript rewrite fences their late events. */
  const startedTurnsBySession = new Map<string, Set<string>>();
  const invalidatedTranscriptTurns = new Map<string, Set<string>>();
  const rewrittenSessions = new Set<string>();
  const transcriptRewriteFences = new Map<
    string,
    { turnIds: Set<string>; events: AgentEventEnvelope[]; forgotten: boolean }
  >();
  /**
   * (sessionId, turnId) -> who typed the words of that turn, and the session's
   * latest turn. Both are read by a tool call deciding whether it may assume the
   * owner approved what it is doing.
   */
  const turnOrigins = new Map<string, TurnOrigin>();
  const latestTurnBySession = new Map<string, string>();

  function recordTurnStart(sessionId: string, turnId: string): void {
    const id = sessionId.trim();
    const turn = turnId.trim();
    if (!id || !turn) return;
    const turns = startedTurnsBySession.get(id) ?? new Set<string>();
    turns.add(turn);
    startedTurnsBySession.set(id, turns);
  }

  /**
   * Who typed the words of a session's current turn.
   *
   * A turn Main started itself — item mail, the greeting, a wake-up — carries
   * words nobody typed, so a dispatch from inside it must not assume the owner
   * approved anything. Keyed by turn rather than by session so a late read of an
   * older turn cannot answer for a newer one, and cleared when the turn is
   * released so a stale key cannot outlive it.
   */
  function recordTurnOrigin(sessionId: string, turnId: string, origin: TurnOrigin): void {
    const id = sessionId.trim();
    const turn = turnId.trim();
    if (!id || !turn) return;
    turnOrigins.set(planSubmissionTurnKey(id, turn), origin);
    // The session's latest turn is the one a tool call belongs to: a tool call
    // names its session and (when the runtime declares it) its turn, and the
    // dispatcher reads the session when it has only that.
    latestTurnBySession.set(id, turn);
  }

  /** The origin of a turn, or `owner` when nothing was recorded for it. */
  function turnOriginOf(sessionId: string, turnId?: string | null): TurnOrigin {
    const id = sessionId.trim();
    if (!id) return "owner";
    const turn = turnId?.trim() || latestTurnBySession.get(id);
    if (!turn) return "owner";
    return turnOrigins.get(planSubmissionTurnKey(id, turn)) ?? "owner";
  }

  function beginTranscriptRewrite(sessionId: string): TranscriptRewriteLease {
    const id = sessionId.trim();
    if (!id) throw new Error("sessionId is required for transcript rewrite");
    if (transcriptRewriteFences.has(id)) {
      throw new Error("a transcript rewrite is already active for this session");
    }
    const state = {
      turnIds: new Set(startedTurnsBySession.get(id) ?? []),
      events: [] as AgentEventEnvelope[],
      forgotten: false,
    };
    transcriptRewriteFences.set(id, state);

    const finish = (committed: boolean): AgentEventEnvelope[] => {
      if (transcriptRewriteFences.get(id) !== state) return [];
      transcriptRewriteFences.delete(id);
      if (state.forgotten) {
        clearTranscriptRewriteHistory(id);
        return [];
      }
      if (!committed) return state.events;

      const invalidated = invalidatedTranscriptTurns.get(id) ?? new Set<string>();
      for (const turnId of state.turnIds) invalidated.add(turnId);
      invalidatedTranscriptTurns.set(id, invalidated);
      rewrittenSessions.add(id);
      startedTurnsBySession.delete(id);
      state.events.length = 0;
      return [];
    };

    return {
      commit: () => {
        finish(true);
      },
      rollback: () => finish(false),
    };
  }

  function deferTranscriptEvent(envelope: AgentEventEnvelope): boolean {
    const state = transcriptRewriteFences.get(envelope.sessionId.trim());
    if (!state) return false;
    state.events.push(envelope);
    return true;
  }

  function isStaleTranscriptEvent(
    envelope: AgentEventEnvelope,
    currentTurnId: string | undefined,
  ): boolean {
    const sessionId = envelope.sessionId.trim();
    const turnId = envelope.turnId?.trim() || currentTurnId?.trim();
    if (turnId && invalidatedTranscriptTurns.get(sessionId)?.has(turnId)) return true;
    return rewrittenSessions.has(sessionId) && !turnId;
  }

  function forgetTranscriptRewriteHistory(sessionId: string): void {
    const id = sessionId.trim();
    if (!id) return;
    const fence = transcriptRewriteFences.get(id);
    if (fence) {
      fence.forgotten = true;
      return;
    }
    clearTranscriptRewriteHistory(id);
  }

  function clearTranscriptRewriteHistory(sessionId: string): void {
    startedTurnsBySession.delete(sessionId);
    invalidatedTranscriptTurns.delete(sessionId);
    rewrittenSessions.delete(sessionId);
  }

  async function acquireSessionOperation(sessionId: string): Promise<() => void> {
    const id = sessionId.trim();
    const previous = sessionOperationTails.get(id) ?? Promise.resolve();
    let resolveCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      resolveCurrent = resolve;
    });
    const tail = previous.then(() => current);
    sessionOperationTails.set(id, tail);
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      resolveCurrent();
      if (sessionOperationTails.get(id) === tail) {
        sessionOperationTails.delete(id);
      }
    };
  }

  function addActiveTurnUsage(
    sessionId: string,
    usage: MessageUsage | undefined,
  ): void {
    if (!usage) return;
    const next = addUsage(activeTurnUsages.get(sessionId), usage);
    if (next) activeTurnUsages.set(sessionId, next);
  }

  const activeToolCallKey = (sessionId: string, toolCallId: string) =>
    sessionId + ":" + toolCallId;

  /**
   * The composite (sessionId, turnId) key. Plan submission tracking, turn
   * settlements and turn finalizations all address a turn through this one rule,
   * so no module joins the two ids on its own. A session id never contains a
   * colon, which is what lets the busy check below find a session's turns by
   * prefix.
   */
  const planSubmissionTurnKey = (sessionId: string, turnId: string) =>
    sessionId + ":" + turnId;

  function waitForTurnSettlement(sessionId: string, turnId: string): Promise<void> {
    if (activeTurns.get(sessionId) !== turnId) return Promise.resolve();
    const key = planSubmissionTurnKey(sessionId, turnId);
    return new Promise((resolve) => {
      const waiters = turnSettlements.get(key) ?? new Set<() => void>();
      waiters.add(resolve);
      turnSettlements.set(key, waiters);
    });
  }

  /**
   * True while `turnId` still owns the session's live turn. A late terminal event
   * naming an older turn must not settle, release or answer for the current one.
   */
  function isActiveTurn(sessionId: string, turnId: string | null | undefined): boolean {
    if (typeof turnId !== "string") return false;
    const id = sessionId.trim();
    const turn = turnId.trim();
    if (!id || !turn) return false;
    return activeTurns.get(id) === turn;
  }

  /**
   * Record that this turn was cancelled. Called before the cancel request is
   * issued, so a terminal event arriving while it is in flight cannot restate the
   * abort as a completion. A session without a live turn keeps its existing
   * cancel behaviour but locks nothing and therefore announces nothing.
   */
  function lockAbortReason(sessionId: string, turnId: string | null | undefined): void {
    if (!isActiveTurn(sessionId, turnId)) return;
    pendingAbortReasons.set(
      planSubmissionTurnKey(sessionId.trim(), String(turnId).trim()),
      "aborted",
    );
  }

  /**
   * The reason locked for this turn, without consuming it: the lock lives until
   * the turn's teardown releases it, so an abort that is read by the finalization
   * is still visible to a terminal event arriving later in the same turn.
   * Only the turn the lock belongs to can read it.
   */
  function peekAbortReason(
    sessionId: string,
    turnId: string | null | undefined,
  ): TurnEndReason | undefined {
    if (typeof turnId !== "string") return undefined;
    const id = sessionId.trim();
    const turn = turnId.trim();
    if (!id || !turn) return undefined;
    return pendingAbortReasons.get(planSubmissionTurnKey(id, turn));
  }

  /** Drop a turn's lock. Called from that turn's own teardown, by identity. */
  function clearAbortReason(sessionId: string, turnId: string | null | undefined): void {
    if (typeof turnId !== "string") return;
    const id = sessionId.trim();
    const turn = turnId.trim();
    if (!id || !turn) return;
    pendingAbortReasons.delete(planSubmissionTurnKey(id, turn));
  }
  /**
   * Drop a turn's records when it can no longer finalize itself: its settlement
   * waiters and its cancellation lock. Only that turn's key is touched, so a
   * newer turn on the same session keeps its own records. Idempotent.
   */
  function releaseTurnClaims(sessionId: string, turnId: string): void {
    const key = planSubmissionTurnKey(sessionId.trim(), turnId.trim());
    pendingAbortReasons.delete(key);
    // Who typed this turn ends with the turn: a later one is answered by
    // whatever recorded it, never by this.
    turnOrigins.delete(key);
    if (latestTurnBySession.get(sessionId.trim()) === turnId.trim()) {
      latestTurnBySession.delete(sessionId.trim());
    }
    const waiters = turnSettlements.get(key);
    if (!waiters) return;
    turnSettlements.delete(key);
    for (const resolve of waiters) resolve();
  }

  /**
   * Last synchronous gate before a plugin side effect. A turn that is not the
   * session's live turn, has an abort decision recorded, or is already finalizing
   * must not start one. Callers must not await between this check and the
   * dispatch.
   */
  function isTurnDispatchable(
    sessionId: string,
    turnId: string | null | undefined,
  ): boolean {
    if (!isActiveTurn(sessionId, turnId)) return false;
    const key = planSubmissionTurnKey(sessionId.trim(), String(turnId).trim());
    return !pendingAbortReasons.has(key) && !turnFinalizations.has(key);
  }

  /**
   * Whether the session is still occupied by a turn or by its teardown. The queue
   * must stay held across the window where `activeTurns` has already forgotten the
   * turn but its announcement has not run yet, so the finalization records are
   * part of the answer. That table only holds the turns still finalizing, so a
   * prefix scan is bounded by the number of concurrent finalizations and needs no
   * second index.
   */
  function isSessionBusy(sessionId: string): boolean {
    const id = sessionId.trim();
    if (!id) return false;
    if (activeTurns.has(id)) return true;
    const prefix = id + ":";
    for (const key of turnFinalizations.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  /**
   * A root terminal event (`agent_end` / `error`) may only change the live turn's
   * state when it carries the identity of the turn that still owns the session.
   * An event with no identity cannot be attributed to any turn, and one naming
   * another turn belongs to that turn: neither may finish this turn, resolve its
   * approvals or advance its queue. Message and tool rows are unaffected and are
   * still archived as history.
   *
   * Both event entry points call this: the fan-out to Agent Host and the renderer,
   * and the persistence pass, which is a separate call and would otherwise still
   * apply terminal state effects on behalf of a turn that no longer exists.
   */
  function isStaleTerminalEvent(envelope: AgentEventEnvelope): boolean {
    const type = envelope.event.type;
    if (type !== "agent_end" && type !== "error") return false;
    // A delegate's terminal event settles the delegate. The agent runtime keeps a
    // delegate's `agent_end`, `turn_end` and error events inside the delegate, so
    // this is a guard rather than the normal path: a delegate finishing must never
    // end its parent's turn.
    if (envelope.parentToolCallId) return true;
    return !isActiveTurn(envelope.sessionId, envelope.turnId);
  }

  function shouldCreateTaskNotification(sessionId: string): boolean {
    const window = getMainWindow();
    const liveWindow = window !== null && !window.isDestroyed();
    return shouldCreateTaskNotificationPolicy({
      finishingSessionId: sessionId,
      viewingSessionId: getViewingSessionId(),
      windowVisible: liveWindow && window?.isVisible() === true,
      windowFocused: liveWindow && window?.isFocused() === true,
    });
  }

  return {
    /** The live turn map itself: turn identity is read and released through it. */
    activeTurns,
    sessionOperationTails,
    turnSettlements,
    activeTurnUsages,
    turnFinalizations,
    pendingAbortReasons,
    acquireSessionOperation,
    recordTurnStart,
    recordTurnOrigin,
    turnOriginOf,
    beginTranscriptRewrite,
    deferTranscriptEvent,
    isStaleTranscriptEvent,
    forgetTranscriptRewriteHistory,
    addActiveTurnUsage,
    activeToolCallKey,
    planSubmissionTurnKey,
    waitForTurnSettlement,
    shouldCreateTaskNotification,
    isActiveTurn,
    lockAbortReason,
    peekAbortReason,
    clearAbortReason,
    releaseTurnClaims,
    isTurnDispatchable,
    isSessionBusy,
    isStaleTerminalEvent,
  };
}
