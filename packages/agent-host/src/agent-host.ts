import type {
  AgentEvent,
  AgentEventEnvelope,
  AgentPromptAttachment,
  AgentStatus,
  AskToolRequest,
  PlanningStateEvent,
  RacpApprovalRequest,
  RacpApprovalResponse,
  RacpApprovalResult,
  RacpCursor,
  RacpInputRequest,
  RacpInputResponse,
  RacpItemSummary,
  RacpItemType,
  RacpLimits,
  RacpNotifyKind,
  RacpOperation,
  RacpPermissionMode,
  RacpPlanningState,
  RacpPolicy,
  RacpRequestContext,
  RacpRole,
  RacpSession,
  RacpSessionSnapshot,
  RacpSessionStatus,
  RacpTurn,
  RacpTurnAdmission,
  SessionTodoList,
  SessionTodoSnapshot,
  UiMessage,
  VoiceOrigin,
} from "@minih-agent/shared";
import {
  RACP_ACTIVE_TURN_STATUSES,
  RACP_DEFAULT_LIMITS,
  RACP_DEFAULT_POLICY,
  applyMessageUpdate,
  askToolOptionLabel,
  deltaStreamPayloadFits,
  effectiveRemotePermissionMode,
  isDesktopClassDevice,
  racpKindForAgentEvent,
  rolesAllowOperation,
  toSessionTodoList,
  withSessionMediaIds,
} from "@minih-agent/shared";

import { ApprovalBroker, type ApprovalPort } from "./approvals.js";
import { racpError } from "./errors.js";
import { EventHub, type SubscribeParams, type SubscribeResult, type SubscriptionSink } from "./event-log.js";
import {
  MemoryQueueStore,
  RandomIds,
  SystemClock,
  type Clock,
  type IdSource,
  type Principal,
  type QueueReorderDirection,
  type QueueStore,
  type QueuedTurnRecord,
  type RuntimePort,
  type SessionPort,
  type SessionSummary,
  type TurnOrigin,
} from "./ports.js";
import { TurnQueue } from "./turn-queue.js";

export type AgentHostOptions = {
  runtime: RuntimePort;
  sessions: SessionPort;
  approvals: ApprovalPort;
  queueStore?: QueueStore;
  clock?: Clock;
  ids?: IdSource;
  limits?: Partial<RacpLimits>;
  policy?: Partial<RacpPolicy>;
  /** Lifetime for approvals raised while no remote subscriber is attached. */
  localApprovalLifetimeMs?: number;
  /** Whether Host policy lets remote approvers grant `allow-session`. */
  allowRemoteSessionGrants?: boolean;
  /**
   * How long a session may stay idle before its event stream and state are
   * released. Idle means: no active turn, no subscriber, no pending approval or
   * input, and an empty queue. `0` disables the release entirely.
   */
  idleSessionReleaseMs?: number;
  /** Sweep cadence for the idle release and the replay-window bounds. */
  idleSweepIntervalMs?: number;
  /** Bound on the transcript page in a snapshot. */
  snapshotItems?: number;
  /** Called after any change to a session's queue, with the new entries. */
  onQueueChange?: (sessionId: string, entries: QueueEntryView[]) => void;
  /**
   * Called for the four notification-worthy events of protocol §11.6, with ids
   * only: `approval.requested`, `input.requested`, `turn.completed`, and
   * `turn.failed`. This is the one hook a Host link wires to `host.notify`, so
   * the notification decision lives next to the event that causes it instead of
   * being re-derived by observing the durable stream.
   */
  onNotifyEvent?: (event: NotifyEvent) => void;
  /**
   * Called when an interactive request is settled, **whoever** settled it: the
   * desktop's own card, a phone over RACP, an MCP client.
   *
   * It carries the runtime request id and the session, which is exactly what the
   * host's waiting channel needs to close the one record every surface shows
   * (employee mode 0.5 slice 4a). Without it a request answered from the phone
   * would keep its task `person/answer` until the turn ended.
   */
  onInteractiveResolved?: (event: { sessionId: string; requestId: string }) => void;
  /**
   * Schedule one delayed callback, returning its cancel function. Defaults to
   * `setTimeout`/`clearTimeout`.
   *
   * It exists so the silence timeout can be driven by a test's own clock instead
   * of by sleeping: the wait is real time in the application and virtual time in
   * a test, and the code between them is the same code.
   */
  delay?: (ms: number, run: () => void) => () => void;
  /**
   * Claim the durable ledger row of a delivery that a running turn accepted as
   * steering input (schema v46). Without it the row stays `queued` although its
   * content is already in the transcript, and the next drain delivers it again.
   *
   * The implementation owns its own failure handling: it logs and records the
   * failure, and this module never turns a claim failure into a delivery
   * failure, because the input itself was accepted.
   */
  onDeliverySteered?: (input: {
    sessionId: string;
    turnId: string;
    sessionMessageId: string;
  }) => Promise<void>;
};

/**
 * One notification-worthy event (protocol §11.6). The shape is ids and a kind
 * only; nothing about the session's content travels with it, because this is
 * the value that ends up in a push notification.
 */
export type NotifyEvent = {
  kind: RacpNotifyKind;
  sessionId: string;
  approvalId?: string;
  /** Decisions this session still holds for the user, including this event. */
  attentionCount?: number;
  occurredAt: string;
};

/** A queued turn together with the prompt it will send. */
export type QueueEntryView = {
  turn: RacpTurn;
  content: string;
  sessionMessageId?: string;
  userMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  /** Set only for promoted entries; entries are already in delivery order. */
  priority?: number;
};

export type StartTurnParams = {
  sessionId: string;
  idempotencyKey?: string;
  /** Main-private identity captured when authorizing a Live work scope. */
  expectedWorkspaceIdentity?: string | null;
  admission?: RacpTurnAdmission;
  input: {
    text: string;
    attachments?: AgentPromptAttachment[];
    sessionMessageId?: string;
    /** Client-chosen id for the durable user row (D288). */
    userMessageId?: string;
    voiceOrigin?: VoiceOrigin;
  };
  context: RacpRequestContext;
};

export type StartTurnResult = { accepted: true; turn: RacpTurn; cursor: RacpCursor };

export type AgentWorkSnapshot = {
  sessionId: string;
  mode: "agent" | "plan" | "goal";
  state: "idle" | "running" | "waiting-permission" | "waiting-input" | "finalizing";
  activeTurnId?: string;
  activeTurnStatus?: RacpTurn["status"];
  queue: Array<{ queueEntryId: string; position: number }>;
  revision: number;
};

export type AttachParams = {
  sessionId: string;
  role?: RacpRole;
  after?: RacpCursor;
  includeSnapshot?: boolean;
  /**
   * How many history items the snapshot should carry at most (protocol §16.3).
   * Absent keeps the Host's default page; 0 asks for the recovery boundary
   * only — approvals, inputs, and the event cursor, no transcript items — for
   * a client whose transcript comes from `session/history` paging. The Host
   * clamps the value to its own default; a Host that predates the parameter
   * ignores it and sends the default page, which every caller must accept.
   */
  snapshotHistoryLimit?: number;
};

export type AttachResult = {
  session: RacpSession;
  role: RacpRole;
  replayComplete: boolean;
  resyncReason?: "epoch" | "evicted" | "ahead";
  snapshot?: RacpSessionSnapshot;
};

type TurnRecord = RacpTurn & {
  /** A queued input consumed by another turn cannot be canceled retroactively. */
  deliveredIntoTurnId?: string;
  /** Only this input is reserved while runtime delivery is in flight. */
  deliveryPending?: boolean;
  /** The runtime's own turn id when it differs from the RACP id (queued turns). */
  runtimeTurnId?: string;
  principalSubject?: string;
  /**
   * Who typed this turn's words: the person (`owner`) or the Host itself
   * (`host`). Kept beside the turn so a push can say whether silence was even
   * possible; whether a settlement *is* quiet remains the durable host's own
   * answer (`session.endTurn`), never this flag.
   */
  origin?: "owner" | "host";
};

type SessionState = {
  id: string;
  revision: number;
  status: RacpSessionStatus;
  planningState: RacpPlanningState;
  permissionMode: RacpPermissionMode;
  activeTurnId?: string;
  turns: Map<string, TurnRecord>;
  activeItems: Map<string, RacpItemSummary>;
  pendingInputs: Map<string, { request: RacpInputRequest; original: AskToolRequest }>;
  /** True while at least one remote subscriber is attached. */
  remoteSubscribers: number;
  /** The committed checklist, once this Host has read it (§5.8). */
  todos?: SessionTodoList;
};

type IdempotencyEntry = {
  turnId: string;
  inputHash: string;
  sessionId: string;
  userMessageId?: string;
  voiceOrigin?: { callId: string; operationId: string };
};

const MAX_IDEMPOTENCY_ENTRIES = 2000;
const MAX_TURNS_PER_SESSION = 200;

/** Released sessions whose last revision is remembered (bounded LRU). */
const MAX_RELEASED_SESSION_REVISIONS = 5_000;
/** Default idle window before a session's Host state is released. */
const DEFAULT_IDLE_SESSION_RELEASE_MS = 30 * 60 * 1000;
/** Default sweep cadence; the sweep is cheap and only walks live sessions. */
const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 60 * 1000;

/**
 * How long a host-started turn waits for the durable verdict before it is pushed
 * anyway (ADR bot-home-items-waits §9).
 *
 * The settlement lands in the same process — Main forwards it the moment
 * `session.endTurn` answers — so this only bounds a broken or restarted host. It
 * fails toward notifying: silence is the exception, and an answer the person is
 * never told about is the worse error.
 */
const QUIET_VERDICT_WAIT_MS = 30 * 1000;

/**
 * How long a verdict that arrived before its turn closed is kept.
 *
 * A verdict with no close behind it is a turn that died between the two steps;
 * holding it forever would be a leak keyed by an id nobody will mention again.
 */
const QUIET_VERDICT_TTL_MS = 5 * 60 * 1000;

/**
 * A host-started turn that closed before its verdict arrived.
 *
 * One turn answers to two ids — the durable `turns.id` and this Host's record id
 * — and the verdict may name either, so the record is registered under both and
 * carries its own key set. Consuming or abandoning it must drop *every* alias:
 * a leftover key holds a dead timer and would later answer for a turn that is
 * long gone.
 */
type QuietWait = {
  sessionId: string;
  kind: RacpNotifyKind;
  keys: string[];
  cancel: () => void;
};

/** A verdict that arrived before its turn closed, with the timer that drops it. */
type QuietVerdict = {
  sessionId: string;
  quiet: boolean;
  cancel: () => void;
};

/**
 * The headless Agent Host module (rollout R1, D374/D375). It owns session
 * and turn admission, the per-session turn queue, the approval broker, the
 * in-memory event log with epochs, and the snapshot builder, and it has no
 * Electron dependency. Desktop IPC, the local MCP control plane, RACP, and
 * the messaging integration are callers of this one object.
 */
export class AgentHost {
  readonly hub: EventHub;
  readonly queue: TurnQueue;
  readonly approvals: ApprovalBroker;
  readonly limits: RacpLimits;
  readonly policy: RacpPolicy;

  private readonly runtime: RuntimePort;
  private readonly sessions: SessionPort;
  private readonly clock: Clock;
  private readonly ids: IdSource;
  private readonly localApprovalLifetimeMs: number;
  private readonly allowRemoteSessionGrants: boolean;
  private readonly snapshotItems: number;
  private readonly onQueueChange?: (sessionId: string, entries: QueueEntryView[]) => void;
  /** The §11.6 notification hook; see `AgentHostOptions.onNotifyEvent`. */
  private readonly onNotifyEvent?: (event: NotifyEvent) => void;
  /** The one delay implementation; see `AgentHostOptions.delay`. */
  private readonly delay: (ms: number, run: () => void) => () => void;
  private readonly onInteractiveResolved?: (event: {
    sessionId: string;
    requestId: string;
  }) => void;
  private readonly onDeliverySteered?: (input: {
    sessionId: string;
    turnId: string;
    sessionMessageId: string;
  }) => Promise<void>;
  private readonly states = new Map<string, SessionState>();
  private readonly turnIndex = new Map<string, string>();
  private readonly runtimeAliases = new Map<string, string>();
  /** The dequeued turn whose runtime prompt acknowledgement is still pending. */
  private readonly startingQueuedTurns = new Map<string, TurnRecord>();
  private readonly idempotency = new Map<string, IdempotencyEntry>();
  /**
   * Verdicts that arrived before their turn closed, by durable turn id, each
   * with the timer that drops it if the turn never does.
   */
  private readonly quietVerdicts = new Map<string, QuietVerdict>();
  /**
   * Host-started turns that closed before their verdict, by durable turn id,
   * each with the timer that pushes if the verdict never comes.
   */
  private readonly settledWithoutVerdict = new Map<string, QuietWait>();

  /**
   * Drop every alias of one waiting turn, and cancel its single timer.
   *
   * It removes only the aliases that still point at this record: a newer turn
   * may already own one of the same names.
   */
  private forgetQuietWait(waiting: QuietWait): void {
    waiting.cancel();
    for (const key of waiting.keys) {
      if (this.settledWithoutVerdict.get(key) === waiting) this.settledWithoutVerdict.delete(key);
    }
  }
  private readonly draining = new Set<string>();
  /** A pass that arrived while one was running: the queue must be looked at again. */
  private readonly drainPending = new Set<string>();
  private readonly admissions = new Map<string, Promise<void>>();
  /**
   * Last `revision` seen per released session. A recreated `SessionState`
   * starts at 0, so without this a client holding an older expected revision
   * would collide with a session that was merely idle; keeping the number makes
   * revision monotonic for as long as this Host process lives.
   */
  private readonly sessionRevisions = new Map<string, number>();
  private readonly idleSessionReleaseMs: number;
  private readonly idleSweepIntervalMs: number;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: AgentHostOptions) {
    this.runtime = options.runtime;
    this.sessions = options.sessions;
    this.clock = options.clock ?? new SystemClock();
    this.ids = options.ids ?? new RandomIds();
    this.limits = { ...RACP_DEFAULT_LIMITS, ...options.limits };
    this.policy = { ...RACP_DEFAULT_POLICY, ...options.policy };
    this.localApprovalLifetimeMs = options.localApprovalLifetimeMs ?? 120_000;
    this.allowRemoteSessionGrants = options.allowRemoteSessionGrants ?? false;
    this.snapshotItems = options.snapshotItems ?? 50;
    this.idleSessionReleaseMs = options.idleSessionReleaseMs ?? DEFAULT_IDLE_SESSION_RELEASE_MS;
    this.idleSweepIntervalMs = options.idleSweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS;
    this.onQueueChange = options.onQueueChange;
    this.onNotifyEvent = options.onNotifyEvent;
    this.onInteractiveResolved = options.onInteractiveResolved;
    this.delay =
      options.delay ??
      ((ms, run) => {
        const timer = setTimeout(run, ms);
        // Never keep the process alive only for a safety net.
        timer.unref?.();
        return () => clearTimeout(timer);
      });
    this.onDeliverySteered = options.onDeliverySteered;
    this.hub = new EventHub({ clock: this.clock, ids: this.ids, limits: this.limits });
    this.queue = new TurnQueue(options.queueStore ?? new MemoryQueueStore(), this.limits.maxQueuedTurnsPerSession);
    this.approvals = new ApprovalBroker(options.approvals, this.clock);
  }

  /** Restore persisted queue records; every restored session starts held. */
  async start(): Promise<void> {
    await this.queue.restore();
  }

  /**
   * Start the periodic sweep that enforces the replay-window bounds and
   * releases sessions nobody is using. `dispose()` stops it; a Host without a
   * timer (tests, the headless CLI) can call `sweepIdleSessions()` directly.
   */
  startIdleSweep(): void {
    if (this.sweepTimer || this.idleSweepIntervalMs <= 0) return;
    this.sweepTimer = setInterval(() => this.sweepIdleSessions(), this.idleSweepIntervalMs);
    // Never keep the process alive just for housekeeping.
    this.sweepTimer.unref?.();
  }

  /** Stop the sweep timer. The Host is unusable for sweeps afterwards. */
  dispose(): void {
    // A pending silence verdict must not outlive the Host: its timer holds the
    // process open and its map holds ids nobody will ask about again.
    for (const [turnId] of [...this.quietVerdicts]) this.forgetQuietVerdict(turnId);
    for (const [turnId, waiting] of [...this.settledWithoutVerdict]) {
      waiting.cancel();
      this.settledWithoutVerdict.delete(turnId);
    }
    if (!this.sweepTimer) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  /** Drop one parked verdict and its timer. */
  private forgetQuietVerdict(turnId: string): void {
    const parked = this.quietVerdicts.get(turnId);
    if (!parked) return;
    parked.cancel();
    this.quietVerdicts.delete(turnId);
  }

  /** Drop every silence entry that belongs to one session, both directions. */
  private forgetQuietVerdicts(sessionId: string): void {
    for (const [turnId, parked] of [...this.quietVerdicts]) {
      if (parked.sessionId === sessionId) this.forgetQuietVerdict(turnId);
    }
    for (const [turnId, waiting] of [...this.settledWithoutVerdict]) {
      if (waiting.sessionId !== sessionId) continue;
      waiting.cancel();
      this.settledWithoutVerdict.delete(turnId);
    }
  }

  /**
   * One housekeeping pass: apply the replay-window bounds to every stream, then
   * release what has been idle long enough. Returns the released session ids.
   */
  sweepIdleSessions(now: number = this.clock.now()): string[] {
    this.hub.sweep(now);
    if (this.idleSessionReleaseMs <= 0) return [];
    const released: string[] = [];
    for (const sessionId of [...this.states.keys()]) {
      if (this.isIdleSince(sessionId, now)) {
        this.forgetSession(sessionId);
        released.push(sessionId);
      }
    }
    return released;
  }

  /**
   * Release one session's in-memory state: event stream, turn records, item
   * projection, aliases and idempotency entries. The last `revision` is kept so
   * a recreated state stays monotonic.
   *
   * Returns `false` without touching anything when the session is still in use
   * (a live turn, a subscriber, a pending approval or input, a queued turn):
   * dropping it then would strand a caller mid-flight.
   */
  forgetSession(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    if (state) {
      if (this.hasActiveTurn(state)) return false;
      if (state.remoteSubscribers > 0) return false;
      if (state.pendingInputs.size > 0) return false;
      if (this.approvals.list(sessionId).length > 0) return false;
      if (this.queueEntries(sessionId).length > 0) return false;
      this.rememberRevision(sessionId, state.revision);
      for (const turn of state.turns.values()) this.turnIndex.delete(turn.id);
      this.states.delete(sessionId);
    }
    this.forgetQuietVerdicts(sessionId);
    this.runtimeAliases.delete(sessionId);
    this.startingQueuedTurns.delete(sessionId);
    for (const [key, entry] of [...this.idempotency]) {
      if (entry.sessionId === sessionId) this.idempotency.delete(key);
    }
    this.draining.delete(sessionId);
    this.drainPending.delete(sessionId);
    this.hub.dropSession(sessionId);
    return true;
  }

  /** Retained durable events and bytes, for memory diagnostics. */
  eventStreamStats(): ReturnType<EventHub["stats"]> {
    return this.hub.stats();
  }

  /** Sessions whose state is currently held (diagnostics and tests). */
  retainedSessionIds(): string[] {
    return [...this.states.keys()];
  }

  // -------------------------------------------------------------------------
  // Ingest from the runtime / Electron Main
  // -------------------------------------------------------------------------

  /**
   * Feed one normalized runtime event. `interrupted` says the Host recorded
   * the turn as aborted or stopped, so `agent_end` becomes `turn.interrupted`.
   */
  ingest(envelope: AgentEventEnvelope, meta: { interrupted?: boolean } = {}): void {
    const state = this.state(envelope.sessionId);
    const event = envelope.event;
    const turnId = envelope.turnId ? this.resolveTurnId(state, envelope.turnId) : state.activeTurnId;
    const mapping = racpKindForAgentEvent(event.type, { interrupted: meta.interrupted });
    const meta2 = {
      turnId,
      parentToolCallId: envelope.parentToolCallId,
      nestedParentToolCallId: envelope.nestedParentToolCallId,
      agentName: envelope.agentName,
    };

    switch (event.type) {
      case "agent_start": {
        const turn = this.ensureTurn(state, turnId ?? envelope.turnId ?? this.ids.next("turn"));
        turn.status = "running";
        turn.startedAt = turn.startedAt ?? new Date(envelope.ts).toISOString();
        state.activeTurnId = turn.id;
        state.status = "running";
        this.emit(state, mapping.kind, { event }, { ...meta2, turnId: turn.id });
        return;
      }
      case "agent_end":
      case "error": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        if (event.type === "error" && (!turn || !isActive(turn.status))) {
          // A non-terminal provider error is diagnostic only.
          this.emit(state, "turn.activity", { event }, meta2);
          return;
        }
        // A turn settles once. A runtime that reports an error and then the
        // agent's own end used to close the same turn twice, and every close is
        // its own notification: one run produced two pushes, first "failed" and
        // then "completed". The first close already published the outcome, so a
        // repeat report is dropped instead of restating it.
        if (turn && !isActive(turn.status)) return;
        // A terminal report that names no turn and finds none active is the same
        // repeat: the close that already happened cleared the active turn, and
        // closing again would announce a turn that is already over.
        if (!turn && state.activeTurnId === undefined) return;
        this.closeTurn(state, turn, {
          status: event.type === "error" ? "failed" : meta.interrupted ? "interrupted" : "completed",
          endedAt: new Date(envelope.ts).toISOString(),
          ...(event.type === "error"
            ? {
                error: {
                  code: event.error.code,
                  message: event.error.message,
                  retriable: event.error.retriable ?? false,
                  traceId: event.error.traceId ?? "",
                },
              }
            : {}),
          kind: mapping.kind,
          payload: { event },
          meta: meta2,
        });
        return;
      }
      case "message_start":
      case "tool_start":
      case "compaction_start": {
        const item = this.itemFromEvent(event, envelope, turnId, "streaming", mapping.itemType!);
        state.activeItems.set(item.id, item);
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId: item.id, event: this.forClients(event) }, meta2);
        return;
      }
      case "message_update":
      case "tool_update": {
        const itemId = event.type === "message_update" ? event.message.id : event.toolCallId;
        const item = state.activeItems.get(itemId);
        if (item) {
          item.content =
            event.type === "message_update"
              ? applyMessageUpdate(item.content as UiMessage | undefined, event)
              : { ...(item.content as object), partialResult: event.partialResult };
        }
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId, event: this.forClients(event) }, meta2);
        return;
      }
      case "user_message_persisted": {
        const optimistic = state.activeItems.get(event.optimisticMessageId);
        if (!optimistic || optimistic.turnId !== turnId ||
            (optimistic.content as UiMessage)?.role !== "user" || event.message.role !== "user") return;
        state.activeItems.delete(event.optimisticMessageId);
        this.emit(state, mapping.kind, { itemType: "message", itemId: event.message.id, event: this.forClients(event) }, meta2);
        return;
      }
      case "message_end":
      case "tool_end":
      case "compaction_end": {
        const item = this.itemFromEvent(event, envelope, turnId, "completed", mapping.itemType!);
        state.activeItems.delete(item.id);
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId: item.id, event: this.forClients(event) }, meta2);
        // A manual compaction occupies the runtime without a turn; let the
        // queue run once it ends.
        if (event.type === "compaction_end") void this.drain(state.id);
        return;
      }
      case "tool_permission_request": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        if (turn) turn.status = "waiting_approval";
        state.status = "waiting_permission";
        const approval = this.approvals.fromToolPermission(event.request, {
          turnId: turn?.id ?? turnId ?? "",
          revision: state.revision + 1,
          lifetimeMs: this.approvalLifetime(state),
          allowSession: this.allowRemoteSessionGrants,
        });
        this.emit(state, "approval.requested", approval, meta2);
        this.notifyEvent({ kind: "approval.requested", sessionId: state.id, approvalId: approval.id });
        return;
      }
      case "asktool_request": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        if (turn) turn.status = "waiting_input";
        // The session reports the question too (§17.4.1): a phone reading
        // `session/list` could not otherwise tell an agent waiting for an answer
        // from one that is simply busy, and the list is the only screen most
        // users look at.
        state.status = "waiting_input";
        const request = this.inputFromAsktool(event.request, state, turn?.id ?? turnId ?? "", envelope);
        state.pendingInputs.set(request.id, { request, original: event.request });
        this.emit(state, "input.requested", request, meta2);
        this.notifyEvent({ kind: "input.requested", sessionId: state.id, approvalId: request.id });
        return;
      }
      case "planning_state": {
        const planning: PlanningStateEvent = { ...event, sessionId: state.id };
        state.planningState = planning.state;
        const approval = this.approvals.fromPlanningState(planning, {
          turnId: turnId ?? state.activeTurnId ?? "",
          revision: state.revision + 1,
          lifetimeMs: this.approvalLifetime(state),
        });
        this.emit(state, "session.changed", { event: planning }, meta2);
        if (approval) this.emit(state, "approval.requested", approval, meta2);
        this.emitHostSessionChanged(state);
        if (planning.state !== "awaiting_approval") void this.drain(state.id);
        return;
      }
      case "status": {
        this.applyStatus(state, event.status);
        this.emit(state, "turn.activity", { event }, meta2);
        return;
      }
      case "usage":
      case "turn_start":
      case "turn_end":
        this.emit(state, "turn.activity", { event }, meta2);
        return;
      default: {
        const exhaustive: never = event;
        throw new Error(`unhandled agent event ${String((exhaustive as { type?: string }).type)}`);
      }
    }
  }

  /** The local desktop settled an approval through its own card. */
  settleApprovalExternally(
    approvalId: string,
    outcome: { decision?: RacpApprovalResult["decision"]; permissionMode?: RacpPermissionMode; status?: RacpApprovalResult["status"] },
  ): RacpApprovalResult | null {
    const request = this.approvals.get(approvalId);
    if (!request) return null;
    const state = this.state(request.sessionId);
    const result = this.approvals.settle(approvalId, {
      status: outcome.status ?? "resolved",
      decision: outcome.decision,
      permissionMode: outcome.permissionMode,
      revision: state.revision + 1,
    });
    this.afterApproval(state, request.turnId);
    this.emit(state, "approval.resolved", result, { turnId: request.turnId });
    return result;
  }

  /** Announce a session the local user created, renamed, or archived. */
  publishSessionChange(kind: "session.created" | "session.changed" | "session.archived", summary: SessionSummary): void {
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    if (summary.planningState) state.planningState = summary.planningState;
    if (kind !== "session.created") this.emit(state, "session.changed", { session: summary }, {});
    this.hub.publish({ scope: "host", sessionId: summary.id, revision: state.revision, kind, payload: { session: summary } });
  }

  /**
   * The Host's committed checklist changed (`todos.changed` from host-core).
   *
   * It rides the existing `session.changed` event instead of a new kind: every
   * client already refreshes the session record on it, and a phone drops an
   * older revision, so a stale write can never undo a newer one.
   */
  applyTodosChanged(snapshot: SessionTodoSnapshot): void {
    const state = this.state(snapshot.sessionId);
    const list = toSessionTodoList(snapshot);
    if (list && state.todos && state.todos.revision >= list.revision) return;
    if (list) state.todos = list;
    else delete state.todos;
    this.emit(state, "session.changed", { sessionId: state.id, todos: list }, {});
  }

  /** Read the session's committed checklist when the Host offers one (§5.8). */
  private async refreshTodos(state: SessionState): Promise<void> {
    const read = this.sessions.todos?.bind(this.sessions);
    if (!read) return;
    let snapshot: SessionTodoSnapshot | null;
    try {
      snapshot = await read(state.id);
    } catch {
      // A checklist the Host cannot read is not a reason to fail an attach: the
      // session still carries everything else, and the next `session.changed`
      // refreshes it.
      return;
    }
    const list = toSessionTodoList(snapshot);
    // A read that answers "nothing committed" never blanks a list this Host is
    // already showing: the event that produced it came from the same authority.
    if (!list) return;
    if (state.todos && state.todos.revision > list.revision) return;
    state.todos = list;
  }

  // -------------------------------------------------------------------------
  // RACP operations
  // -------------------------------------------------------------------------

  async attach(principal: Principal, params: AttachParams): Promise<AttachResult> {
    this.requireRole(principal, "session/attach");
    const summary = await this.requireSession(params.sessionId);
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    await this.syncPendingApprovals(state);
    const role = params.role ?? highestRole(principal.roles);
    if (!principal.roles.includes(role) && !principal.roles.includes("owner")) {
      throw racpError("FORBIDDEN", `principal does not hold the ${role} role`);
    }
    if (role === "controller" || role === "owner") {
      this.queue.resume(state.id);
      void this.drain(state.id);
    }
    const decision = this.hub.stream(state.id).replay(params.after);
    const replayComplete = decision.status !== "resync";
    const result: AttachResult = {
      session: this.toRacpSession(summary, state),
      role,
      replayComplete,
      ...(decision.status === "resync" ? { resyncReason: decision.reason } : {}),
    };
    if (params.includeSnapshot !== false) {
      result.snapshot = await this.snapshot(state.id, summary, params.snapshotHistoryLimit);
      // The snapshot read the checklist, so the session record in the same
      // answer is rebuilt from it rather than from the pre-read state.
      result.session = this.toRacpSession(summary, state);
    } else {
      // The checklist rides the session record, so a client that attached
      // without a snapshot still needs it read here; the snapshot path above
      // reads it already, and one attach must not cost two reads.
      await this.refreshTodos(state);
      result.session = this.toRacpSession(summary, state);
    }
    return result;
  }

  subscribe(principal: Principal, params: SubscribeParams, sink: SubscriptionSink): SubscribeResult {
    this.requireRole(principal, "events/subscribe");
    if (params.scope === "session") {
      const state = this.state(requireSessionId(params.sessionId));
      state.remoteSubscribers += 1;
      const wrapped: SubscriptionSink = {
        deliver: (envelope) => sink.deliver(envelope),
        close: (error, cursor) => {
          state.remoteSubscribers = Math.max(0, state.remoteSubscribers - 1);
          sink.close(error, cursor);
        },
      };
      return this.hub.subscribe(params, wrapped);
    }
    return this.hub.subscribe(params, sink);
  }

  unsubscribe(subscriptionId: string, sessionId?: string): boolean {
    const removed = this.hub.unsubscribe(subscriptionId);
    if (removed && sessionId) {
      const state = this.state(sessionId);
      state.remoteSubscribers = Math.max(0, state.remoteSubscribers - 1);
    }
    return removed;
  }

  ack(subscriptionId: string, sequence: number): void {
    this.hub.ack(subscriptionId, sequence);
  }

  async startTurn(principal: Principal, params: StartTurnParams): Promise<StartTurnResult> {
    this.requireRole(principal, "turn/start");
    return this.withAdmission(params.sessionId, () => this.startTurnAdmitted(principal, params));
  }

  /**
   * Start a turn Main is writing itself — item mail, the greeting, a wake-up.
   *
   * The origin is a parameter of this method and not of `StartTurnParams` on
   * purpose: the RACP `turn/start` operation is decoded into that type, so a
   * field there would let any protocol client claim the person typed words
   * nobody typed. Only Main holds this class.
   */
  async startHostTurn(principal: Principal, params: StartTurnParams): Promise<StartTurnResult> {
    this.requireRole(principal, "turn/start");
    return this.withAdmission(params.sessionId, () =>
      this.startTurnAdmitted(principal, params, false, "host"),
    );
  }

  /** Append to the shared Host queue even when no turn is currently running. */
  async enqueueTurn(principal: Principal, params: StartTurnParams): Promise<StartTurnResult> {
    this.requireRole(principal, "turn/start");
    const result = await this.withAdmission(params.sessionId, () => this.startTurnAdmitted(principal, params, true));
    await this.drain(params.sessionId);
    return {
      ...result,
      turn: this.getTurn(result.turn.id),
      cursor: this.hub.stream(params.sessionId).cursor(),
    };
  }

  private async startTurnAdmitted(
    principal: Principal,
    params: StartTurnParams,
    forceQueue = false,
    origin: TurnOrigin = "owner",
  ): Promise<StartTurnResult> {
    const summary = await this.requireSession(params.sessionId);
    if (
      params.expectedWorkspaceIdentity !== undefined &&
      summary.workspaceIdentity !== params.expectedWorkspaceIdentity
    ) {
      throw racpError("WORKSPACE_CHANGED", "the session workspace changed after this work scope was authorized");
    }
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    const inputHash = hashInput(params.input);
    const idempotencyKey = params.idempotencyKey ?? params.context.idempotencyKey;
    if (idempotencyKey) {
      const remembered = this.idempotency.get(`${principal.subject}|${idempotencyKey}`);
      if (remembered) {
        if (remembered.inputHash !== inputHash) {
          throw racpError("IDEMPOTENCY_CONFLICT", "the idempotency key was reused with different input");
        }
        const turn = state.turns.get(remembered.turnId);
        if (turn) return { accepted: true, turn: this.toRacpTurn(state, turn), cursor: this.hub.stream(state.id).cursor() };
      }
    }
    const expected = params.context.expectedRevision;
    if (typeof expected === "number" && expected !== state.revision) {
      throw racpError("CONFLICT", "expected session revision is stale", {
        details: { expectedRevision: expected, revision: state.revision },
      });
    }
    const effectivePermissionMode = effectiveRemotePermissionMode({
      sessionMode: summary.permissionMode,
      policy: this.policy,
      pairedDevice: principal.pairedDevice ?? false,
      // Security §3.7: a gateway-origin principal never gets the approver
      // override, and the ceiling applies no matter how the Host configures
      // `applyCeilingToPairedDevices` (pairedDevice is false for it already).
      // A desktop-class device is the one exception (ADR amendment 3,
      // decision 4): it stands where an SSH-paired owner stands.
      approverOverride:
        principal.origin === "gateway" && !isDesktopClassDevice(principal) ? false : principal.approverOverride ?? false,
    });
    const admission: RacpTurnAdmission = forceQueue ? "queue" : params.admission ?? "reject_if_busy";
    const busy = this.isBusy(state);
    let turn: TurnRecord;
    if (busy || forceQueue) {
      if (admission === "reject_if_busy") {
        throw racpError("AGENT_BUSY", "the session already has an active turn");
      }
      const record: QueuedTurnRecord = {
        id: this.ids.next("turn"),
        sessionId: state.id,
        principalSubject: principal.subject,
        content: params.input.text,
        ...(params.input.sessionMessageId ? { sessionMessageId: params.input.sessionMessageId } : {}),
        ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
        ...(params.input.voiceOrigin ? { voiceOrigin: params.input.voiceOrigin } : {}),
        ...(params.input.attachments ? { attachments: params.input.attachments } : {}),
        effectivePermissionMode,
        origin,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        inputHash,
        createdAt: this.clock.now(),
      };
      const position = await this.queue.push(record);
      turn = this.ensureTurn(state, record.id);
      turn.status = "queued";
      turn.admission = "queue";
      turn.queuePosition = position;
      turn.effectivePermissionMode = effectivePermissionMode;
      turn.idempotencyKey = idempotencyKey;
      turn.principalSubject = principal.subject;
      turn.origin = origin;
      this.emit(state, "turn.queued", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
      this.notifyQueue(state.id);
    } else {
      const started = await this.runtime.prompt({
        sessionId: state.id,
        content: params.input.text,
        ...(params.input.sessionMessageId ? { sessionMessageId: params.input.sessionMessageId } : {}),
        ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
        ...(params.input.voiceOrigin ? { voiceOrigin: params.input.voiceOrigin } : {}),
        ...(params.input.attachments ? { attachments: params.input.attachments } : {}),
        effectivePermissionMode,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        principal,
        origin,
      });
      turn = this.ensureTurn(state, started.turnId);
      if (!isTerminal(turn.status) && !isActive(turn.status)) turn.status = "running";
      turn.admission = admission;
      turn.effectivePermissionMode = effectivePermissionMode;
      turn.idempotencyKey = idempotencyKey;
      turn.principalSubject = principal.subject;
      turn.origin = origin;
      state.activeTurnId = turn.id;
      state.status = "running";
    }
    if (idempotencyKey) this.rememberIdempotency(`${principal.subject}|${idempotencyKey}`, {
      turnId: turn.id,
      inputHash,
      sessionId: state.id,
      ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
      ...(params.input.voiceOrigin ? { voiceOrigin: params.input.voiceOrigin } : {}),
    });
    return { accepted: true, turn: this.toRacpTurn(state, turn), cursor: this.hub.stream(state.id).cursor() };
  }

  getTurn(turnId: string): RacpTurn {
    const state = this.stateForTurn(turnId);
    return this.toRacpTurn(state, state.turns.get(turnId)!);
  }

  /** Read-only, session-scoped reconciliation for an already issued request key. */
  lookupTurnByIdempotency(
    principal: Principal,
    request: {
      sessionId: string;
      idempotencyKey: string;
      userMessageId: string;
      voiceOrigin: { callId: string; operationId: string };
    },
  ): RacpTurn | undefined {
    this.requireRole(principal, "turn/get");
    const { sessionId, idempotencyKey, userMessageId, voiceOrigin } = request;
    if (!sessionId.trim() || !idempotencyKey.trim() || !userMessageId.trim()) return undefined;
    const remembered = this.idempotency.get(`${principal.subject}|${idempotencyKey}`);
    const rememberedMatches = remembered?.sessionId === sessionId &&
      remembered.userMessageId === userMessageId &&
      remembered.voiceOrigin?.callId === voiceOrigin.callId &&
      remembered.voiceOrigin.operationId === voiceOrigin.operationId;
    const queued = this.queue.list(sessionId).find((record) =>
      record.idempotencyKey === idempotencyKey &&
      record.userMessageId === userMessageId &&
      record.voiceOrigin?.callId === voiceOrigin.callId &&
      record.voiceOrigin.operationId === voiceOrigin.operationId,
    );
    const turnId = rememberedMatches ? remembered.turnId : queued?.id;
    if (!turnId) return undefined;
    const state = this.states.get(sessionId);
    const turn = state?.turns.get(turnId);
    if (state && turn?.sessionId === sessionId) return this.toRacpTurn(state, turn);
    if (queued?.id === turnId) {
      return {
        id: queued.id,
        sessionId: queued.sessionId,
        status: "queued",
        admission: "queue",
        effectivePermissionMode: queued.effectivePermissionMode,
        ...(queued.idempotencyKey ? { idempotencyKey: queued.idempotencyKey } : {}),
      };
    }
    return undefined;
  }

  /** Capture the current Host-owned turn identity synchronously at ingress. */
  observeWorkTarget(sessionId: string): { activeTurnId: string | null } {
    const state = this.states.get(sessionId);
    const active = state?.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    return { activeTurnId: active && isActive(active.status) ? active.id : null };
  }

  /** Read live work state without loading transcript history or message text. */
  async workSnapshot(sessionId: string): Promise<AgentWorkSnapshot> {
    const summary = await this.requireSession(sessionId);
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    const active = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    const queue = this.queue.list(state.id).map((record, index) => ({ queueEntryId: record.id, position: index + 1 }));
    const pendingApprovals = this.approvals.list(sessionId).length > 0;
    const pendingInputs = state.pendingInputs.size > 0;
    const activeStatus = active?.status;
    const workState: AgentWorkSnapshot["state"] = pendingApprovals || activeStatus === "waiting_approval"
      ? "waiting-permission"
      : pendingInputs || activeStatus === "waiting_input"
        ? "waiting-input"
        : activeStatus !== undefined && isActive(activeStatus)
          ? "running"
          : "idle";
    return {
      sessionId: state.id,
      mode: summary.mode,
      state: workState,
      ...(active ? { activeTurnId: active.id, activeTurnStatus: active.status } : {}),
      queue,
      revision: state.revision,
    };
  }

  async stopTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/stop");
    const state = this.stateForTurn(turnId);
    const turn = state.turns.get(turnId)!;
    if (turn.status === "queued") return this.cancelTurn(principal, turnId);
    if (isActive(turn.status)) await this.runtime.stop(state.id);
    return this.toRacpTurn(state, turn);
  }

  async interruptTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/interrupt");
    const state = this.stateForTurn(turnId);
    const turn = state.turns.get(turnId)!;
    if (turn.status === "queued") return this.cancelTurn(principal, turnId);
    if (isActive(turn.status)) await this.runtime.abort(state.id, turn.runtimeTurnId ?? turn.id);
    return this.toRacpTurn(state, turn);
  }

  async cancelTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/cancel");
    const state = this.stateForTurn(turnId);
    return this.withAdmission(state.id, async () => {
      const turn = state.turns.get(turnId)!;
      if (turn.deliveryPending || turn.deliveredIntoTurnId || turn.status !== "queued") {
        if (turn.status === "canceled" && !turn.deliveryPending && !turn.deliveredIntoTurnId) return this.toRacpTurn(state, turn);
        throw racpError("CONFLICT", "the queued message has already started; use Stop to stop the running turn");
      }
      return this.cancelQueued(state, turn);
    });
  }

  /** Remove a collaboration delivery from both the live and durable queue. */
  async cancelSessionMessage(principal: Principal, sessionId: string, messageId: string): Promise<boolean> {
    this.requireRole(principal, "turn/cancel");
    return this.withAdmission(sessionId, async () => {
      const record = this.queue.list(sessionId).find((entry) => entry.sessionMessageId === messageId);
      if (!record) return false;
      const state = this.state(sessionId);
      await this.cancelQueued(state, this.ensureTurn(state, record.id));
      return true;
    });
  }

  /** Promote queued input and deliver it into the active turn when possible. */
  async prioritizeTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/prioritize");
    const state = this.stateForTurn(turnId);
    const runtimeTurnId = await this.withAdmission(state.id, async () => {
      const turn = state.turns.get(turnId)!;
      if (turn.deliveryPending || turn.deliveredIntoTurnId || turn.status !== "queued") {
        throw racpError("CONFLICT", "only a queued turn can be prioritized");
      }
      if (!(await this.queue.promote(state.id, turn.id))) {
        throw racpError("CONFLICT", "the turn is already prioritized");
      }
      this.afterQueueMove(state, turn.id);
      return this.activeRuntimeTurnId(state);
    });
    // Runtime delivery stays outside admission so slow steering cannot block
    // cancellation or admission of other inputs.
    if (runtimeTurnId) await this.deliverPromotedBlock(state, runtimeTurnId, principal);
    return this.toRacpTurn(state, this.ensureTurn(state, turnId));
  }

  private activeRuntimeTurnId(state: SessionState): string | undefined {
    const turn = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    return turn && isActive(turn.status) ? turn.runtimeTurnId ?? turn.id : undefined;
  }

  /**
   * Swap a queued turn with its adjacent plain-queue neighbour. A promoted
   * entry, an entry already at that edge, or a missing entry is a no-op
   * (`moved: false`). Reordering uses the same controller permission as
   * prioritizing: RACP has no separate reorder operation.
   */
  async reorderTurn(
    principal: Principal,
    turnId: string,
    direction: QueueReorderDirection,
  ): Promise<{ moved: boolean }> {
    this.requireRole(principal, "turn/prioritize");
    const state = this.stateForTurn(turnId);
    return this.withAdmission(state.id, async () => {
      const turn = state.turns.get(turnId)!;
      if (turn.deliveryPending || turn.deliveredIntoTurnId || turn.status !== "queued") {
        throw racpError("CONFLICT", "only a queued turn can be reordered");
      }
      if (!(await this.queue.reorder(state.id, turn.id, direction))) return { moved: false };
      this.afterQueueMove(state, turn.id);
      return { moved: true };
    });
  }

  /** Publish one queue move and let an idle session drain the new head. */
  private afterQueueMove(state: SessionState, turnId: string): void {
    this.renumberQueue(state);
    const turn = state.turns.get(turnId);
    if (turn) this.emit(state, "turn.queued", { turn: this.toRacpTurn(state, turn) }, { turnId });
    this.notifyQueue(state.id);
    this.queue.resume(state.id);
    void this.drain(state.id);
  }

  async respondApproval(principal: Principal, response: RacpApprovalResponse): Promise<RacpApprovalResult> {
    this.requireRole(principal, "approval/respond");
    const request = this.approvals.get(response.approvalId);
    const remembered = this.approvals.result(response.approvalId);
    if (!request && !remembered) throw racpError("NOT_FOUND", `approval ${response.approvalId} is not open`);
    const state = this.state((request ?? { sessionId: this.sessionOfResult(response.approvalId) }).sessionId);
    if (response.decision === "allow-session" && !this.allowRemoteSessionGrants && !principal.pairedDevice) {
      throw racpError("FORBIDDEN", "remote session grants are not allowed by Host policy");
    }
    // Security §3.7 (gate 25): a gateway-origin principal never grants
    // `allow-session`, regardless of `allowRemoteSessionGrants`. This is not a
    // default; Host policy cannot widen it. A desktop-class device is the one
    // exception (ADR amendment 3, decision 4): the target Host verified a
    // same-account computer's proof, so it stands where an SSH-paired owner
    // stands. A phone or browser device, and any record written before the
    // class existed, stays refused.
    if (response.decision === "allow-session" && principal.origin === "gateway" && !isDesktopClassDevice(principal)) {
      throw racpError("FORBIDDEN", "gateway-paired devices cannot grant allow-session");
    }
    const result = await this.approvals.resolve(response, principal, state.revision + 1);
    if (!result.alreadyResolved) {
      this.afterApproval(state, request?.turnId);
      this.emit(state, "approval.resolved", result, { turnId: request?.turnId });
      this.resolvedInteractively(state.id, response.approvalId);
    }
    return result;
  }

  async respondInput(principal: Principal, response: RacpInputResponse): Promise<{ inputId: string; status: "resolved" }> {
    this.requireRole(principal, "input/respond");
    let found: { state: SessionState; entry: { request: RacpInputRequest; original: AskToolRequest } } | undefined;
    for (const state of this.states.values()) {
      const entry = state.pendingInputs.get(response.inputId);
      if (entry) found = { state, entry };
    }
    if (!found) throw racpError("NOT_FOUND", `input request ${response.inputId} is not open`);
    const { state, entry } = found;
    if (response.answers.length !== entry.request.questions.length) {
      throw racpError("INVALID_ARGUMENT", "answers must match the number of questions");
    }
    await this.runtime.respondInput({
      requestId: entry.original.requestId,
      sessionId: entry.original.sessionId,
      answers: response.answers,
    });
    state.pendingInputs.delete(response.inputId);
    const turn = state.turns.get(entry.request.turnId);
    if (turn && turn.status === "waiting_input") turn.status = "running";
    // One answered question among several leaves the session waiting: the status
    // follows what is still open, not what was just closed.
    if (state.status === "waiting_input" && state.pendingInputs.size === 0) {
      state.status = state.activeTurnId ? "running" : "idle";
    }
    this.emit(state, "input.resolved", { inputId: response.inputId, status: "resolved", by: principal.subject }, { turnId: entry.request.turnId });
    this.resolvedInteractively(state.id, entry.original.requestId);
    return { inputId: response.inputId, status: "resolved" };
  }

  async history(
    principal: Principal,
    params: { sessionId: string; beforeItemId?: string; limit?: number },
  ): Promise<{ items: RacpItemSummary[]; hasMore: boolean; revision: number }> {
    this.requireRole(principal, "session/history");
    const state = this.state(params.sessionId);
    const limit = Math.max(1, Math.min(params.limit ?? 100, 200));
    const page = await this.sessions.history(params.sessionId, {
      limit,
      ...(params.beforeItemId ? { beforeItemId: params.beforeItemId } : {}),
    });
    return { ...page, revision: state.revision };
  }

  async snapshot(sessionId: string, summary?: SessionSummary, snapshotHistoryLimit?: number): Promise<RacpSessionSnapshot> {
    const resolved = summary ?? (await this.requireSession(sessionId));
    const state = this.state(sessionId);
    // The checklist is part of the session record a client attaches to, so a
    // snapshot read it fresh rather than trusting a cached copy that a missed
    // `todos.changed` could have left behind.
    await this.refreshTodos(state);
    // A client that only needs the recovery boundary (approvals, inputs, the
    // event cursor) asks for zero history items: the transcript reaches it
    // through `session/history` paging, as it does for a phone. The clamp keeps
    // an unknown caller from raising the Host's own default.
    const limit = snapshotHistoryLimit === undefined
      ? this.snapshotItems
      : Math.max(0, Math.min(snapshotHistoryLimit, this.snapshotItems));
    const page = limit > 0
      ? await this.sessions.history(sessionId, { limit })
      : { items: [], hasMore: true };
    const activeTurn = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    return {
      session: this.toRacpSession(resolved, state),
      ...(activeTurn ? { activeTurn: this.toRacpTurn(state, activeTurn) } : {}),
      queuedTurns: this.queue.list(sessionId).map((record) => this.toRacpTurn(state, this.ensureTurn(state, record.id))),
      items: page.items,
      activeItems: [...state.activeItems.values()],
      pendingApprovals: this.approvals.list(sessionId),
      pendingInputs: [...state.pendingInputs.values()].map((entry) => entry.request),
      hasMoreHistory: page.hasMore,
      cursor: this.hub.stream(sessionId).cursor(),
      revision: state.revision,
      generatedAt: new Date(this.clock.now()).toISOString(),
    };
  }

  pendingApprovals(sessionId?: string): RacpApprovalRequest[] {
    return this.approvals.list(sessionId);
  }

  /**
   * Open interactive inputs of one session, oldest first: the same entries a
   * late-attaching client reads as `snapshot().pendingInputs`, without a
   * history read. The paired original request carries the runtime request id
   * and tool call the answer has to be resolved against.
   */
  pendingInputRequests(sessionId: string): Array<{ input: RacpInputRequest; original: AskToolRequest }> {
    return [...this.state(sessionId).pendingInputs.values()].map((entry) => ({
      input: entry.request,
      original: entry.original,
    }));
  }

  /** The RACP view of a session the caller already fetched: its durable summary plus live state. */
  describeSession(summary: SessionSummary): RacpSession {
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    return this.toRacpSession(summary, state);
  }

  queuedTurns(sessionId: string): RacpTurn[] {
    return this.queueEntries(sessionId).map((entry) => entry.turn);
  }

  /** Queued turns with their prompts, in delivery order. */
  queueEntries(sessionId: string): QueueEntryView[] {
    const state = this.state(sessionId);
    return this.queue.list(sessionId).map((record) => ({
      turn: this.toRacpTurn(state, this.ensureTurn(state, record.id)),
      content: record.content,
      ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
      ...(record.userMessageId ? { userMessageId: record.userMessageId } : {}),
      ...(record.voiceOrigin ? { voiceOrigin: record.voiceOrigin } : {}),
      ...(record.attachments ? { attachments: record.attachments } : {}),
      ...(record.priority !== undefined ? { priority: record.priority } : {}),
    }));
  }

  /**
   * Close one turn because its owner (Electron Main / the runtime) settled it.
   *
   * `ingest` only sees terminal *events*, and a real abort does not always
   * produce one that is allowed to land: Main drops a terminal event for a turn
   * it no longer owns (`isStaleTerminalEvent`), and the runtime need not emit one
   * at all. The Host would then keep the turn active and never release the queue
   * it holds, so the settlement itself closes the turn here. Idempotent: a turn
   * that is already terminal only retries the drain.
   */
  endTurn(
    sessionId: string,
    turnId: string,
    status: TurnRecord["status"],
    options: { error?: NonNullable<TurnRecord["error"]> } = {},
  ): void {
    const state = this.state(sessionId);
    const turn = state.turns.get(this.resolveTurnId(state, turnId));
    if (turn && isActive(turn.status)) {
      this.closeTurn(state, turn, {
        status,
        endedAt: new Date(this.clock.now()).toISOString(),
        ...(options.error ? { error: options.error } : {}),
        kind: turnEventKindForStatus(status),
        // A settlement this Host performs itself must carry the same payload a
        // runtime error event publishes, or a client renders a failed turn with
        // no reason at all: the failure banner reads `payload.event.error`.
        payload: options.error ? { event: { type: "error", error: options.error } } : {},
        meta: { turnId: turn.id },
      });
      return;
    }
    void this.drain(state.id);
  }

  /** Let the queue of an idle session run, e.g. after the runtime became free. */
  kick(sessionId: string): void {
    void this.drain(sessionId);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Apply one terminal turn state, release everything that turn held, publish
   * it, and let the queue run. Both entry points — a terminal runtime event and
   * a settlement reported by the turn's owner — funnel through here.
   */
  private closeTurn(
    state: SessionState,
    turn: TurnRecord | undefined,
    outcome: {
      status: TurnRecord["status"];
      endedAt: string;
      error?: NonNullable<TurnRecord["error"]>;
      kind: Parameters<EventHub["publish"]>[0]["kind"];
      payload: Record<string, unknown>;
      meta: { turnId?: string; parentToolCallId?: string; nestedParentToolCallId?: string; agentName?: string };
    },
  ): void {
    if (turn) {
      turn.status = outcome.status;
      turn.endedAt = outcome.endedAt;
      if (outcome.error) turn.error = outcome.error;
    }
    if (turn === undefined || state.activeTurnId === turn.id) {
      state.activeTurnId = undefined;
    }
    state.activeItems.clear();
    state.status = "idle";
    for (const closed of this.approvals.cancelForSession(state.id, state.revision + 1)) {
      this.emit(state, "approval.resolved", closed, outcome.meta);
    }
    for (const [inputId] of state.pendingInputs) {
      state.pendingInputs.delete(inputId);
      this.emit(state, "input.resolved", { inputId, status: "canceled" }, outcome.meta);
    }
    this.emit(state, outcome.kind, outcome.payload, outcome.meta);
    this.emitSessionChanged(state);
    // A settled turn is one of the four events a push may report, and only the
    // two the operator asked for: `turn.completed` and `turn.failed`. An
    // interrupted or canceled turn is the user's own action — they are looking
    // at the client — so it is not a notification (protocol §11.6).
    if (outcome.status === "completed") this.reportSettledTurn(state, turn, "turn.completed");
    else if (outcome.status === "failed") this.reportSettledTurn(state, turn, "turn.failed");
    void this.drain(state.id);
  }

  /**
   * Report one notification-worthy event (§11.6). A listener failure must never
   * affect the turn or the approval it describes, so it is swallowed: a push is
   * best-effort by construction.
   */
  /** Tell the embedding Host that one interactive request is settled. */
  private resolvedInteractively(sessionId: string, requestId: string): void {
    if (!this.onInteractiveResolved || !requestId) return;
    this.onInteractiveResolved({ sessionId, requestId });
  }

  /**
   * Take the durable host's verdict on one turn (ADR bot-home-items-waits §9).
   *
   * Called by Main with the value `session.endTurn` returned — Main forwards it
   * and decides nothing. The verdict belongs to the *durable* turn, while this
   * Host may close its own record of that turn either before or after it
   * arrives, so the two halves meet in `quietVerdicts` instead of at a call.
   *
   * `settledTurnId` is the durable `turns.id` (`TurnRecord.runtimeTurnId` for a
   * turn this Host queued, its own id otherwise). An unknown turn still parks
   * its verdict briefly: a close for it may be one tick behind.
   */
  settleTurnVerdict(turnId: string, quiet: boolean): void {
    const id = String(turnId ?? "").trim();
    if (!id) return;
    const effective = quiet === true;

    // The close may already be waiting for this verdict under either of its two
    // names. Consuming the record drops both, so the other alias cannot linger
    // with a dead timer and answer for a later turn.
    const waiting = this.settledWithoutVerdict.get(id);
    if (waiting) {
      this.forgetQuietWait(waiting);
      if (!effective) {
        this.notifyEvent({ kind: waiting.kind, sessionId: waiting.sessionId });
      }
      return;
    }

    // A verdict is only meaningful while its turn is waiting to close.
    //   - an owner turn can never be quiet, so its verdict would hold a timer
    //     and an id nobody reads;
    //   - a turn that already closed has been reported, and parking its verdict
    //     would let a late or repeated call re-open a turn that is over.
    // Neither parks. An unknown turn keeps the current behavior: a close for it
    // may be one tick behind.
    const known = this.turnAuthority(id);
    if (known?.origin === "owner") return;
    if (known && known.status !== "running" && known.status !== "queued") return;

    // The close has not happened yet. Park the verdict until it does, or until
    // the wait says nobody is coming.
    const sessionId = known?.sessionId ?? this.turnIndex.get(id) ?? "";
    const cancel = this.delay(QUIET_VERDICT_TTL_MS, () => {
      this.quietVerdicts.delete(id);
    });
    this.quietVerdicts.set(id, { sessionId, quiet: effective, cancel });
  }

  /**
   * What this Host knows about a turn's authority, looked up by either of the
   * names a caller may hold.
   *
   * `turnIndex` only maps a record id to its session, so a durable
   * `runtimeTurnId` is found by scanning the sessions this Host is holding —
   * which it does only when asked, never on the ordinary reporting path.
   */
  private turnAuthority(turnId: string):
    | { sessionId: string; origin?: "owner" | "host"; status: TurnRecord["status"] }
    | undefined {
    const indexed = this.turnIndex.get(turnId);
    if (indexed) {
      const turn = this.states.get(indexed)?.turns.get(turnId);
      if (turn) {
        return {
          sessionId: indexed,
          status: turn.status,
          ...(turn.origin ? { origin: turn.origin } : {}),
        };
      }
    }
    for (const [sessionId, state] of this.states) {
      for (const turn of state.turns.values()) {
        if (turn.runtimeTurnId !== turnId) continue;
        return {
          sessionId,
          status: turn.status,
          ...(turn.origin ? { origin: turn.origin } : {}),
        };
      }
    }
    return undefined;
  }

  /**
   * Report one settled turn, unless the verdict that belongs to it says the bot
   * found nothing worth saying.
   *
   * Only a turn the Host itself started can be quiet, and only an explicit
   * verdict suppresses it. An owner turn, a failure, or a settlement whose
   * verdict never arrives is pushed: every uncertain case fails toward telling
   * the person, because a push nobody needed costs less than an answer nobody
   * heard.
   */
  private reportSettledTurn(
    state: SessionState,
    turn: TurnRecord | undefined,
    kind: RacpNotifyKind,
  ): void {
    // One turn answers to two names: the durable `turns.id` Main settles it by
    // (`runtimeTurnId` once the runtime reported one) and this Host's own
    // record id. The verdict may arrive under either, so both are looked up and
    // both are registered on one record.
    const keys = [turn?.runtimeTurnId, turn?.id].filter(
      (key): key is string => typeof key === "string" && key.length > 0,
    );

    if (kind === "turn.failed") {
      // A failure is never quiet, so nothing can suppress it — and any claim
      // parked for this turn is spent, under every name it holds.
      for (const key of keys) {
        const parked = this.quietVerdicts.get(key);
        if (parked) this.forgetQuietVerdict(key);
        const waiting = this.settledWithoutVerdict.get(key);
        if (waiting) this.forgetQuietWait(waiting);
      }
      this.notifyEvent({ kind, sessionId: state.id });
      return;
    }

    const answered = keys.find((key) => this.quietVerdicts.has(key));
    if (answered) {
      // Verdict first: consume it, and push only if it was not quiet. The
      // verdict is read before it is dropped for exactly this reason.
      const parked = this.quietVerdicts.get(answered);
      this.forgetQuietVerdict(answered);
      if (!parked?.quiet) this.notifyEvent({ kind, sessionId: state.id });
      return;
    }

    if (turn?.origin === "host" && keys.length > 0) {
      // Close first: wait for the verdict, and push if it never arrives. The one
      // record is registered under both names and removed by itself.
      const waiting: QuietWait = {
        sessionId: state.id,
        kind,
        keys,
        cancel: () => {},
      };
      waiting.cancel = this.delay(QUIET_VERDICT_WAIT_MS, () => {
        // Still waiting means the verdict never came: push, then clean up. A
        // record already consumed by a verdict has nothing to say here.
        const stillWaiting = keys.some((key) => this.settledWithoutVerdict.get(key) === waiting);
        this.forgetQuietWait(waiting);
        if (stillWaiting) this.notifyEvent({ kind, sessionId: state.id });
      });
      for (const key of keys) this.settledWithoutVerdict.set(key, waiting);
      return;
    }
    this.notifyEvent({ kind, sessionId: state.id });
  }

  private notifyEvent(event: { kind: RacpNotifyKind; sessionId: string; approvalId?: string }): void {
    if (!this.onNotifyEvent) return;
    // How much still waits for the user in this session, right now, including the
    // event being reported. The phone shows it as the app badge, and only the Host
    // can count it (§17.6.2).
    const state = this.states.get(event.sessionId);
    const attentionCount = state ? this.approvals.list(event.sessionId).length + state.pendingInputs.size : 1;
    try {
      this.onNotifyEvent({ ...event, attentionCount, occurredAt: new Date(this.clock.now()).toISOString() });
    } catch {
      // Never let a notification hook fail a turn.
    }
  }

  private notifyQueue(sessionId: string): void {
    if (!this.onQueueChange) return;
    try {
      this.onQueueChange(sessionId, this.queueEntries(sessionId));
    } catch {
      // A listener failure must not affect the queue.
    }
  }

  private async drainAdmitted(sessionId: string): Promise<void> {
      while (true) {
        const state = this.state(sessionId);
        if (this.queue.isHeld(sessionId) || this.isOccupied(state)) return;
        const head = this.queue.peek(sessionId);
        const headTurn = head ? this.ensureTurn(state, head.id) : undefined;
        if (headTurn?.deliveryPending) return;
        if (headTurn?.deliveredIntoTurnId) {
          if (!(await this.removeDeliveredInput(state, headTurn.id))) return;
          continue;
        }
        const record = await this.queue.shift(sessionId);
        if (!record) return;
        const turn = this.ensureTurn(state, record.id);
        this.startingQueuedTurns.set(sessionId, turn);
        try {
          const started = await this.runtime.prompt({
            sessionId,
            content: record.content,
            ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
            ...(record.userMessageId ? { userMessageId: record.userMessageId } : {}),
            ...(record.voiceOrigin ? { voiceOrigin: record.voiceOrigin } : {}),
            ...(record.attachments ? { attachments: record.attachments } : {}),
            effectivePermissionMode: record.effectivePermissionMode,
            ...(record.idempotencyKey ? { idempotencyKey: record.idempotencyKey } : {}),
            ...(record.origin === "host" ? { origin: "host" as const } : {}),
            principal: { subject: record.principalSubject, roles: ["controller"] },
          });
          turn.runtimeTurnId = started.turnId;
          this.runtimeAliases.set(started.turnId, turn.id);
          if (!isActive(turn.status)) turn.status = "running";
          turn.queuePosition = undefined;
          turn.startedAt = turn.startedAt ?? new Date(this.clock.now()).toISOString();
          state.activeTurnId = turn.id;
          state.status = "running";
          this.renumberQueue(state);
          this.renumberQueue(state);
          this.notifyQueue(sessionId);
          // The rest of the promoted block joins this turn as user input, so the
          // messages stay adjacent instead of waiting for their own turns
          // (ADR 0265). A runtime without steering keeps the previous behavior.
          void this.deliverPromotedBlock(state, started.turnId);
          return;
        } catch (error) {
          turn.status = "failed";
          turn.endedAt = new Date(this.clock.now()).toISOString();
          turn.error = {
            code: (error as { code?: string }).code ?? "INTERNAL",
            message: error instanceof Error ? error.message : String(error),
            retriable: false,
            traceId: "",
          };
          this.emit(state, "turn.failed", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
          this.renumberQueue(state);
          this.notifyQueue(sessionId);
        } finally {
          this.startingQueuedTurns.delete(sessionId);
        }
      }
  }

  private async drain(sessionId: string): Promise<void> {
    if (this.draining.has(sessionId)) {
      // The pass already running may have decided to stop before this request
      // arrived — the session was still busy, or the queue had not been written
      // yet. Dropping the request here is what strands a queue, so remember it
      // and let the running pass take another look before it finishes.
      this.drainPending.add(sessionId);
      return;
    }
    this.draining.add(sessionId);
    try {
      do {
        this.drainPending.delete(sessionId);
        await this.withAdmission(sessionId, () => this.drainAdmitted(sessionId));
      } while (this.drainPending.has(sessionId));
    } finally {
      this.draining.delete(sessionId);
    }
  }

  /**
   * Deliver promoted input into the active runtime turn (ADR 0265).
   * Runtime refusals are retried within a bounded budget; undelivered input
   * remains queued for its own turn at the next boundary.
   */
  private async deliverPromotedBlock(state: SessionState, runtimeTurnId: string, principal?: Principal): Promise<void> {
    const steer = this.runtime.steer?.bind(this.runtime);
    if (!steer) return;
    for (let attempt = 0; attempt < PROMOTED_DELIVERY_ATTEMPTS; attempt += 1) {
      const head = await this.withAdmission(state.id, async () => {
        const record = this.queue.peek(state.id);
        if (!record || record.priority === undefined) return undefined;
        if (this.activeRuntimeTurnId(state) !== runtimeTurnId) return undefined;
        const active = state.turns.get(state.activeTurnId!);
        const externalDesktopTurn = active?.principalSubject === undefined && active?.runtimeTurnId === undefined;
        // Immediate delivery accepts only the paired caller's own input.
        if (principal && (!principal.pairedDevice || record.principalSubject !== principal.subject)) return undefined;
        // Desktop turns require a caller because they have no module admission ceiling.
        if (externalDesktopTurn && !principal) return undefined;
        // Steering preserves grants: Desktop turns use the session mode;
        // module-admitted turns use their principal-specific ceiling.
        const activePermissionMode = externalDesktopTurn
          ? state.permissionMode
          : active?.effectivePermissionMode;
        if (activePermissionMode !== record.effectivePermissionMode) return undefined;
        const turn = this.ensureTurn(state, record.id);
        if (turn.deliveryPending || turn.deliveredIntoTurnId) return undefined;
        turn.deliveryPending = true;
        return record;
      });
      if (!head) return;
      let accepted = false;
      try {
        ({ accepted } = await steer({
          sessionId: state.id,
          turnId: runtimeTurnId,
          content: head.content,
          ...(head.sessionMessageId ? { sessionMessageId: head.sessionMessageId } : {}),
          ...(head.userMessageId ? { userMessageId: head.userMessageId } : {}),
          ...(head.voiceOrigin ? { voiceOrigin: head.voiceOrigin } : {}),
          ...(head.attachments ? { attachments: head.attachments } : {}),
          principal: { subject: head.principalSubject, roles: ["controller"] },
        }));
      } catch {
        // The runtime adapter reports transport failures; leave refused input queued.
        accepted = false;
      }
      const cleaned = await this.withAdmission(state.id, async () => {
        const turn = this.ensureTurn(state, head.id);
        turn.deliveryPending = false;
        if (!accepted) return true;
        // Record acceptance before persistence: failed cleanup is never cancellation.
        this.markDeliveredIntoAnotherTurn(state, head.id, runtimeTurnId);
        return this.removeDeliveredInput(state, head.id);
      });
      if (accepted && head.sessionMessageId) {
        // The transcript already holds this input, so the ledger must stop saying
        // it is queued — otherwise the next drain starts a second turn for work
        // that is already delivered (schema v46). Claimed after acceptance and
        // before the drain below: a refused steer must leave the row claimable.
        await this.claimSteeredDelivery(state.id, runtimeTurnId, head.sessionMessageId);
      }
      // Completion may have tried to drain while this input was reserved.
      void this.drain(state.id);
      if (!cleaned) return;
      if (!accepted) await delay(PROMOTED_DELIVERY_RETRY_MS);
    }
  }

  /** Keep accepted inputs out of execution even when durable cleanup fails. */
  private async removeDeliveredInput(state: SessionState, turnId: string): Promise<boolean> {
    try {
      await this.queue.remove(state.id, turnId);
      this.renumberQueue(state);
      this.notifyQueue(state.id);
      return true;
    } catch {
      this.emit(state, "turn.activity", {
        event: {
          type: "error",
          error: {
            code: "INTERNAL",
            message: "Delivered input could not be removed from the durable queue",
            retriable: true,
            traceId: "",
          },
        },
      }, { turnId });
      return false;
    }
  }

  /**
   * Tell the host that this delivery's turn is the turn that just took it.
   *
   * A delivery folded into a running turn never gets a turn of its own, so
   * without this claim its ledger row keeps saying `queued` and the next drain
   * delivers it a second time. The hook owns logging and compensation; a
   * rejection here must not undo an input the runtime already accepted.
   */
  private async claimSteeredDelivery(
    sessionId: string,
    turnId: string,
    sessionMessageId: string,
  ): Promise<void> {
    if (!this.onDeliverySteered) return;
    try {
      await this.onDeliverySteered({ sessionId, turnId, sessionMessageId });
    } catch {
      // An implementation that throws instead of handling its own failure still
      // must not fail the delivery that already happened.
    }
  }

  /**
   * An injected entry never runs its own turn: its input was delivered into the
   * turn that was already running, and the transcript rows come from that turn's
   * steering messages. Its RACP turn is canceled so no client is left believing a
   * queued turn is still waiting.
   */
  private markDeliveredIntoAnotherTurn(state: SessionState, turnId: string, runtimeTurnId: string): void {
    const turn = state.turns.get(turnId);
    // A delivered entry is queued, not active: it never occupied the session, so
    // the check is "not already terminal" rather than `isActive`.
    if (!turn || isTerminal(turn.status)) return;
    turn.deliveredIntoTurnId = runtimeTurnId;
    turn.status = "canceled";
    turn.queuePosition = undefined;
    turn.endedAt = new Date(this.clock.now()).toISOString();
    this.emit(state, "turn.canceled", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
  }

  /** Keep busy checks and queue writes atomic across concurrent senders. */
  private async withAdmission<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.admissions.get(sessionId) ?? Promise.resolve();
    const result = previous.then(operation);
    const settled = result.then(() => undefined, () => undefined);
    this.admissions.set(sessionId, settled);
    try {
      return await result;
    } finally {
      if (this.admissions.get(sessionId) === settled) this.admissions.delete(sessionId);
    }
  }

  private async cancelQueued(state: SessionState, turn: TurnRecord): Promise<RacpTurn> {
    if (turn.deliveryPending || turn.deliveredIntoTurnId) {
      throw racpError("CONFLICT", "the queued message has already started; use Stop to stop the running turn");
    }
    const removed = await this.queue.remove(state.id, turn.id);
    if (removed || turn.status === "queued") {
      turn.status = "canceled";
      turn.queuePosition = undefined;
      turn.endedAt = new Date(this.clock.now()).toISOString();
      this.emit(state, "turn.canceled", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
      this.renumberQueue(state);
      this.notifyQueue(state.id);
    }
    return this.toRacpTurn(state, turn);
  }

  private renumberQueue(state: SessionState): void {
    this.queue.list(state.id).forEach((record, index) => {
      const turn = state.turns.get(record.id);
      if (turn) turn.queuePosition = index + 1;
    });
  }

  private afterApproval(state: SessionState, turnId: string | undefined): void {
    const turn = turnId ? state.turns.get(turnId) : undefined;
    if (turn && turn.status === "waiting_approval" && this.approvals.list(state.id).length === 0) {
      turn.status = "running";
    }
    if (state.status === "waiting_permission" && this.approvals.list(state.id).length === 0) {
      // An open question still holds the session, so answering an approval cannot
      // quietly resume it (§17.4: the two attention states are separate).
      state.status = state.pendingInputs.size > 0 ? "waiting_input" : state.activeTurnId ? "running" : "idle";
    }
  }

  private async syncPendingApprovals(state: SessionState): Promise<void> {
    const synced = await this.approvals.syncPendingTools(state.id, {
      turnId: state.activeTurnId ?? "",
      revision: state.revision,
      lifetimeMs: this.policy.approvalLifetimeMs,
      allowSession: this.allowRemoteSessionGrants,
    });
    const remoteExpiresAt = new Date(this.clock.now() + this.policy.approvalLifetimeMs).toISOString();
    for (const entry of state.pendingInputs.values()) {
      if (remoteExpiresAt > entry.request.expiresAt) {
        entry.request.expiresAt = remoteExpiresAt;
      }
    }
    if (synced.length > 0 || this.approvals.list(state.id).length > 0) {
      state.status = "waiting_permission";
      const turn = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
      if (turn && isActive(turn.status)) turn.status = "waiting_approval";
    }
  }

  private approvalLifetime(state: SessionState): number {
    return state.remoteSubscribers > 0 ? this.policy.approvalLifetimeMs : this.localApprovalLifetimeMs;
  }

  private applyStatus(state: SessionState, status: AgentStatus): void {
    // Pending approvals and questions outrank what the runtime reports (§17.4.1):
    // tool permissions live in host-core and asktool inputs live in the Host, so
    // the runtime's `status` event reports `pendingToolConfirmations: 0` while a
    // card is still open.
    if (status.isRunning && this.approvals.list(state.id).length > 0) {
      state.status = "waiting_permission";
      if (status.planningState) state.planningState = status.planningState;
      return;
    }
    if (state.pendingInputs.size > 0) {
      state.status = "waiting_input";
      if (status.planningState) state.planningState = status.planningState;
      return;
    }
    if (status.isRunning) {
      state.status = status.pendingToolConfirmations > 0 ? "waiting_permission" : "running";
    } else if (state.status === "running" || state.status === "waiting_permission") {
      state.status = "idle";
    }
    if (status.planningState) state.planningState = status.planningState;
  }

  private emit(
    state: SessionState,
    kind: Parameters<EventHub["publish"]>[0]["kind"],
    payload: unknown,
    meta: { turnId?: string; parentToolCallId?: string; nestedParentToolCallId?: string; agentName?: string },
  ): void {
    const durable = racpDurable(kind);
    if (durable) state.revision += 1;
    this.hub.publish({
      scope: "session",
      sessionId: state.id,
      ...(meta.turnId ? { turnId: meta.turnId } : {}),
      revision: state.revision,
      kind,
      ...(meta.parentToolCallId ? { parentToolCallId: meta.parentToolCallId } : {}),
      ...(meta.nestedParentToolCallId ? { nestedParentToolCallId: meta.nestedParentToolCallId } : {}),
      ...(meta.agentName ? { agentName: meta.agentName } : {}),
      payload: this.boundPayload(payload),
    });
  }

  private emitSessionChanged(state: SessionState): void {
    this.emit(state, "session.changed", { sessionId: state.id, status: state.status, planningState: state.planningState }, {});
    this.emitHostSessionChanged(state);
  }

  private emitHostSessionChanged(state: SessionState): void {
    this.hub.publish({
      scope: "host",
      sessionId: state.id,
      revision: state.revision,
      kind: "session.changed",
      payload: { sessionId: state.id, status: state.status, planningState: state.planningState },
    });
  }

  private boundPayload(payload: unknown): unknown {
    if (deltaStreamPayloadFits(payload, this.limits.maxFrameBytes)) return payload;
    const encoded = JSON.stringify(payload);
    if (encoded === undefined || encoded.length <= this.limits.maxFrameBytes) return payload;
    const record = (payload ?? {}) as { event?: { type?: string }; itemId?: string; itemType?: string };
    return {
      truncated: true,
      ...(record.itemType ? { itemType: record.itemType } : {}),
      ...(record.itemId ? { itemId: record.itemId } : {}),
      event: record.event ? { type: record.event.type } : undefined,
      preview: encoded.slice(0, 2_000),
    };
  }

  /**
   * The event as a remote client receives it.
   *
   * A message carrying readable images gains their `mediaId`s here, with the same
   * helper the history projection uses. Without this the live item is the one the
   * phone keeps — it never refetches history — and an image the user just sent
   * would render as a file name for the rest of the session.
   */
  private forClients(event: AgentEvent): AgentEvent {
    if (
      event.type === "message_start" ||
      event.type === "message_end" ||
      event.type === "message_update" ||
      event.type === "user_message_persisted"
    ) {
      return { ...event, message: withSessionMediaIds(event.message) };
    }
    return event;
  }
  private itemFromEvent(
    event: AgentEvent,
    envelope: AgentEventEnvelope,
    turnId: string | undefined,
    status: "streaming" | "completed",
    itemType: RacpItemType,
  ): RacpItemSummary {
    let id: string;
    let content: unknown;
    switch (event.type) {
      case "message_start":
      case "message_end":
        id = event.message.id;
        content = withSessionMediaIds(event.message);
        break;
      case "tool_start":
        id = event.toolCallId;
        content = { toolCallId: event.toolCallId, toolName: event.toolName, args: event.args };
        break;
      case "tool_end":
        id = event.toolCallId;
        content = { toolCallId: event.toolCallId, result: event.result, isError: event.isError ?? false };
        break;
      case "compaction_start":
        id = `compaction:${turnId ?? envelope.ts}`;
        content = { reason: event.reason };
        break;
      case "compaction_end":
        id = event.mark?.id ?? `compaction:${turnId ?? envelope.ts}`;
        content = { reason: event.reason, ok: event.ok, mark: event.mark };
        break;
      default:
        id = this.ids.next("item");
        content = event;
    }
    return {
      id,
      turnId: turnId ?? "",
      itemType,
      status,
      createdAt: new Date(envelope.ts).toISOString(),
      ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
      ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
      ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
      content,
    };
  }

  private inputFromAsktool(
    request: AskToolRequest,
    state: SessionState,
    turnId: string,
    envelope: AgentEventEnvelope,
  ): RacpInputRequest {
    return {
      id: request.requestId,
      sessionId: state.id,
      turnId,
      expiresAt: new Date(this.clock.now() + this.approvalLifetime(state)).toISOString(),
      ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
      ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
      ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
      questions: request.questions.map((question, index) => ({
        id: `${request.requestId}:${index}`,
        question: question.question,
        // RACP v1 keeps answer choices as labels; the desktop-only description
        // remains local to the inline asktool card.
        options: question.options.map(askToolOptionLabel),
        multiSelect: question.multiSelect ?? false,
      })),
    };
  }

  private toRacpSession(summary: SessionSummary, state: SessionState): RacpSession {
    return {
      id: summary.id,
      title: summary.title,
      ...(summary.projectId ? { projectId: summary.projectId } : {}),
      ...(summary.workspaceLabel ? { workspaceLabel: summary.workspaceLabel } : {}),
      ...(summary.providerId ? { providerId: summary.providerId } : {}),
      ...(summary.modelId ? { modelId: summary.modelId } : {}),
      ...(summary.modelLabel ? { modelLabel: summary.modelLabel } : {}),
      ...(summary.thinkingLevel ? { thinkingLevel: summary.thinkingLevel } : {}),
      mode: summary.mode,
      status: state.status,
      planningState: state.planningState,
      permissionMode: summary.permissionMode,
      ...(state.activeTurnId ? { activeTurnId: state.activeTurnId } : {}),
      queuedTurnIds: this.queue.list(summary.id).map((record) => record.id),
      ...(state.todos ? { todos: state.todos } : {}),
      revision: state.revision,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
    };
  }

  private toRacpTurn(state: SessionState, turn: TurnRecord): RacpTurn {
    const position = turn.status === "queued" ? this.queue.position(state.id, turn.id) : undefined;
    return {
      id: turn.id,
      sessionId: turn.sessionId,
      status: turn.status,
      admission: turn.admission,
      ...(position ? { queuePosition: position } : {}),
      effectivePermissionMode: turn.effectivePermissionMode,
      ...(turn.idempotencyKey ? { idempotencyKey: turn.idempotencyKey } : {}),
      ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
      ...(turn.endedAt ? { endedAt: turn.endedAt } : {}),
      ...(turn.error ? { error: turn.error } : {}),
    };
  }

  private ensureTurn(state: SessionState, turnId: string): TurnRecord {
    let turn = state.turns.get(turnId);
    if (!turn) {
      turn = {
        id: turnId,
        sessionId: state.id,
        status: "queued",
        admission: "reject_if_busy",
        effectivePermissionMode: state.permissionMode,
      };
      state.turns.set(turnId, turn);
      this.turnIndex.set(turnId, state.id);
      while (state.turns.size > MAX_TURNS_PER_SESSION) {
        const oldest = state.turns.keys().next().value;
        if (oldest === undefined || oldest === state.activeTurnId) break;
        state.turns.delete(oldest);
        this.turnIndex.delete(oldest);
      }
    }
    return turn;
  }

  private resolveTurnId(state: SessionState, runtimeTurnId: string): string {
    const alias = this.runtimeAliases.get(runtimeTurnId);
    if (alias) return alias;
    // prompt() can emit events before returning its runtime id. The starting
    // record has already left the queue; the new head belongs to another turn.
    const starting = this.startingQueuedTurns.get(state.id);
    if (starting && !starting.runtimeTurnId && !state.turns.has(runtimeTurnId)) {
      starting.runtimeTurnId = runtimeTurnId;
      this.runtimeAliases.set(runtimeTurnId, starting.id);
      return starting.id;
    }
    return runtimeTurnId;
  }

  private stateForTurn(turnId: string): SessionState {
    const sessionId = this.turnIndex.get(turnId);
    if (!sessionId) throw racpError("NOT_FOUND", `turn ${turnId} is unknown`);
    return this.state(sessionId);
  }

  private sessionOfResult(approvalId: string): string {
    for (const state of this.states.values()) {
      if (this.approvals.result(approvalId) && state.turns.size >= 0) return state.id;
    }
    throw racpError("NOT_FOUND", `approval ${approvalId} is unknown`);
  }

  private isBusy(state: SessionState): boolean {
    return this.isOccupied(state) || this.queue.size(state.id) > 0;
  }

  /** The session cannot start a turn right now, queue aside. */
  private isOccupied(state: SessionState): boolean {
    return (
      this.hasActiveTurn(state) ||
      state.planningState === "awaiting_approval" ||
      (this.runtime.isBusy?.(state.id) ?? false)
    );
  }

  private hasActiveTurn(state: SessionState): boolean {
    const turn = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    return Boolean(turn && isActive(turn.status));
  }

  /**
   * A session is idle when nothing can still happen to it and the last durable
   * activity is older than `idleSessionReleaseMs`. Anything that could resume —
   * a turn, a subscriber, an approval, an input, a queued turn — keeps it.
   */
  private isIdleSince(sessionId: string, now: number): boolean {
    const state = this.states.get(sessionId);
    if (!state) return false;
    if (this.hasActiveTurn(state)) return false;
    if (state.remoteSubscribers > 0) return false;
    if (state.pendingInputs.size > 0) return false;
    if (this.approvals.list(sessionId).length > 0) return false;
    if (this.queueEntries(sessionId).length > 0) return false;
    const lastActivity = this.hub.lastActivityFor(sessionId);
    // No stream means no durable activity was ever recorded; there is nothing
    // to age out, so the session is not idle by this rule.
    if (lastActivity === null) return false;
    return now - lastActivity >= this.idleSessionReleaseMs;
  }

  /** Remember a released session's revision without growing without bound. */
  private rememberRevision(sessionId: string, revision: number): void {
    this.sessionRevisions.delete(sessionId);
    this.sessionRevisions.set(sessionId, revision);
    while (this.sessionRevisions.size > MAX_RELEASED_SESSION_REVISIONS) {
      const oldest = this.sessionRevisions.keys().next().value;
      if (oldest === undefined) break;
      this.sessionRevisions.delete(oldest);
    }
  }

  private rememberIdempotency(key: string, entry: IdempotencyEntry): void {
    this.idempotency.set(key, entry);
    while (this.idempotency.size > MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = this.idempotency.keys().next().value;
      if (oldest === undefined) break;
      this.idempotency.delete(oldest);
    }
  }

  private requireRole(principal: Principal, operation: RacpOperation): void {
    if (!rolesAllowOperation(principal.roles, operation)) {
      throw racpError("FORBIDDEN", `principal lacks the role for ${operation}`);
    }
  }

  private async requireSession(sessionId: string): Promise<SessionSummary> {
    const summary = await this.sessions.get(sessionId);
    if (!summary) throw racpError("NOT_FOUND", `session ${sessionId} is unknown`);
    return summary;
  }

  private state(sessionId: string): SessionState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = {
        id: sessionId,
        revision: this.sessionRevisions.get(sessionId) ?? 0,
        status: "idle",
        planningState: "inactive",
        permissionMode: "ask",
        turns: new Map(),
        activeItems: new Map(),
        pendingInputs: new Map(),
        remoteSubscribers: 0,
      };
      this.states.set(sessionId, state);
    }
    return state;
  }
}

function isActive(status: RacpTurn["status"]): boolean {
  return RACP_ACTIVE_TURN_STATUSES.includes(status);
}

/** A turn that can no longer change: canceled or settled by its own run. */
function isTerminal(status: TurnRecord["status"]): boolean {
  return !isActive(status) && status !== "queued";
}

/** The RACP event kind that publishes one terminal turn state. */
function turnEventKindForStatus(
  status: RacpTurn["status"],
): Parameters<EventHub["publish"]>[0]["kind"] {
  switch (status) {
    case "completed":
      return "turn.completed";
    case "failed":
      return "turn.failed";
    case "interrupted":
      return "turn.interrupted";
    case "canceled":
      return "turn.canceled";
    default:
      throw new Error(`turn status ${status} is not terminal`);
  }
}

function racpDurable(kind: Parameters<EventHub["publish"]>[0]["kind"]): boolean {
  return kind !== "turn.activity" && kind !== "item.delta" && kind !== "tool.progress" && kind !== "terminal.output";
}

function highestRole(roles: RacpRole[]): RacpRole {
  if (roles.includes("owner")) return "owner";
  if (roles.includes("controller")) return "controller";
  if (roles.includes("approver")) return "approver";
  return "viewer";
}

function requireSessionId(sessionId: string | undefined): string {
  if (!sessionId) throw racpError("INVALID_ARGUMENT", "sessionId is required");
  return sessionId;
}

/** Small stable hash so a reused idempotency key with other input is detected. */
export function hashInput(input: StartTurnParams["input"]): string {
  const encoded = JSON.stringify({
    text: input.text,
    attachments: input.attachments ?? [],
    ...(input.sessionMessageId ? { sessionMessageId: input.sessionMessageId } : {}),
  });
  let hash = 5381;
  for (let index = 0; index < encoded.length; index += 1) {
    hash = ((hash << 5) + hash + encoded.charCodeAt(index)) | 0;
  }
  return `${encoded.length}:${(hash >>> 0).toString(16)}`;
}

export type { UiMessage };

/** Bounded attempts to fold a promoted entry into the turn that just started. */
const PROMOTED_DELIVERY_ATTEMPTS = 8;
/** Gap between those attempts: the runtime accepts input once its run is live. */
const PROMOTED_DELIVERY_RETRY_MS = 150;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
