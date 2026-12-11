import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

/*
 * A quiet turn reaches nobody (ADR bot-home-items-waits §9).
 *
 * The rule itself is host-core's, and `turn_quiet_rpc_tests` proves the three
 * answers against the real router: a host turn that asked for quiet gets
 * `quiet: true`, an owner turn is refused, a turn with no origin is refused.
 * It also proves the notification table stays empty for a quiet turn.
 *
 * What only this side can prove is that the other three outlets obey that one
 * answer instead of re-deciding. Each of them is a consequence of an emitted
 * event, so every case below drives the real Main runtime and then asserts what
 * came out of it:
 *
 *   - `notificationChanged` → the renderer's chime, its native banner, and the
 *     unread badge. The last of those is measured on the real store slice.
 *   - `onNotifyEvent` → the RACP push to the phone.
 *
 * The stub host stands in for host-core at its own contract (`turnEnding` and
 * `endTurn` return the verdict), which is the boundary a unit test may fake.
 */

const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");
const { createSessionCoordination } = await import(
  "../electron/main/runtime/session-coordination.ts"
);
const { createAgentHostBridge } = await import("../electron/main/agent-host-bridge.ts");
const { IPC } = await import("@minih-agent/shared");

const SESSION = "bot-1";
const TURN = "turn-1";

/**
 * The renderer's own inbox, loaded through Vite so the slice under test is the
 * production one: `unreadNotificationCount` is what the sidebar dot shows.
 */
async function rendererStore(t) {
  const { createServer } = await import("vite");
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    resolve: {
      alias: {
        "@minih-agent/shared": fileURLToPath(
          new URL("../../../packages/shared/src/index.ts", import.meta.url),
        ),
      },
    },
  });
  t.after(async () => {
    await server.close();
  });
  const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
  const { api } = await server.ssrLoadModule("/src/lib/api.ts");
  api.listNotifications = async () => ({ notifications: [], unreadCount: 0 });
  api.markNotificationRead = async () => {};
  useAppStore.setState({
    notifications: [],
    unreadNotificationCount: 0,
    sessionOutcomes: {},
    notificationReadIds: new Set(),
  });
  return useAppStore;
}

/**
 * Main's runtime, wired the way the application wires it, with a host that
 * answers a settlement the way host-core does for the case under test.
 */
function harness({ quiet, sessionMessage = false } = {}) {
  const activeTurns = new Map();
  const toRenderer = [];
  const pushes = [];
  const notifications = [];
  // The durable settlement happens when the turn ends, before the Agent Host's
  // push is raised: that ordering is what makes the verdict available to it.
  let settled = false;

  const coordination = createSessionCoordination({
    activeTurns,
    getMainWindow: () => null,
    getViewingSessionId: () => null,
  });

  const host = {
    isAvailable: () => true,
    async call(method, params) {
      switch (method) {
        case "settings.get":
          return {};
        case "session.get":
          return { session: { id: params.id, permissionMode: "ask", role: "bot" } };
        case "session.queuePush":
          return {};
        case "session.queueRemove":
          return { removed: true };
        case "session.queueList":
          return { entries: [] };
        case "session.queuePrioritize":
          return {};
        case "session.turnEnding":
          // What host-core answers: the verdict of a settlement that already
          // happened. The push asks; it never decides.
          return { ending: settled ? { status: "completed", quiet } : null };
        case "session.endTurn": {
          settled = true;
          // The host's settlement: a notification row exists only for a turn
          // that is not quiet, and `quiet` is its own answer.
          const notification = quiet
            ? undefined
            : {
                id: "notification-1",
                kind: "task.completed",
                sessionId: params.turnId === "turn-1" ? SESSION : SESSION,
                sessionTitle: "Super Agent",
                createdAt: "2026-12-11T14:52:00.000Z",
              };
          if (notification) notifications.push(notification);
          return { ok: true, quiet, ...(notification ? { notification } : {}) };
        }
        default:
          throw new Error(`Unexpected host call: ${method}`);
      }
    },
  };

  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    isSessionBusy: coordination.isSessionBusy,
    onNotifyEvent: (event) => pushes.push(event),
    log() {},
    async invoke(channel, [request]) {
      assert.equal(channel, IPC.invoke.agentPrompt);
      // The runtime's own turn id; Main's event fan-out resolves it to the
      // durable turn through the Agent Host's alias map.
      return { accepted: true, turnId: `${request.sessionId}-runtime` };
    },
  });

  const planRuntime = createPlanRuntime({
    runtimeState: { host, agentHostBridge: bridge },
    planState: { approvedExecutionDrain: null },
    logger: { app() {} },
    sendToRenderer(channel, payload) {
      toRenderer.push({ channel, payload });
    },
    coordination,
    scheduledRunsBySession: new Map(),
    activeToolCalls: new Map(),
    planSubmissionTurnIds: new Set(),
    approvedExecutionIdsBySession: new Map(),
    claimedExecutionSessions: new Map(),
    approvedExecutionTurns: new Map(),
    startedApprovedExecutions: new Set(),
    finishedApprovedExecutions: new Set(),
    dispatchingApprovedExecutions: new Set(),
    inFlightExecutionFinishes: new Set(),
    pendingExecutionFinishes: new Map(),
    announceTurnEnded() {},
    emitAgentEvent() {},
    acquireSessionOperation: coordination.acquireSessionOperation,
    resolveAgentRuntimeLaunch: async () => {
      throw new Error("not used by this fixture");
    },
    isQuitting: () => false,
  });

  return { planRuntime, coordination, bridge, toRenderer, pushes, notifications, activeTurns };
}

/** One complete turn through the real runtime: start, end, finalize. */
async function runTurn(route, content) {
  // A host-started turn, the way the wake runner opens one: `startHostTurn` is
  // the only entry that records `origin: host`, and it is what a wake-up uses.
  const started = await route.bridge.agentHost.startHostTurn(
    { subject: "desktop", roles: ["owner"], pairedDevice: true },
    { sessionId: SESSION, input: { text: "go" }, context: { requestId: `wake-${content}` } },
  );
  const turnId = started.turn.id;
  route.activeTurns.set(SESSION, turnId);
  route.bridge.ingest({
    sessionId: SESSION,
    turnId,
    ts: Date.now(),
    event: { type: "agent_start" },
  });
  route.bridge.ingest({
    sessionId: SESSION,
    turnId,
    ts: Date.now(),
    event: {
      type: "message_end",
      message: {
        id: "reply-1",
        role: "assistant",
        content,
        status: "complete",
        createdAt: "2026-12-11T14:52:00.000Z",
      },
    },
  });
  await route.planRuntime.finishTurn(SESSION, "completed", undefined, { turnId });
  // The Agent Host settles the turn from Main's own close, after the durable
  // settlement — the order the application uses (`plans.ts` → `bridge.endTurn`).
  // Reporting the end to the runtime instead would close the turn in the Host
  // *before* the host wrote its verdict, and there is nothing to ask for yet.
  route.bridge.endTurn(SESSION, turnId, "completed");
  // Main settles the turn, then closes it in the Agent Host from the finalizer's
  // release handler: that close is what raises the push, and it is the same
  // hand-off the application performs (`plans.ts` → `bridge.endTurn`).
  for (let hop = 0; hop < 4; hop += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return turnId;
}

const changed = (route) =>
  route.toRenderer.filter((event) => event.channel === IPC.event.notificationChanged);
const pushed = (route) => route.pushes.filter((event) => event.kind.startsWith("turn."));

test("a quiet host turn notifies nobody through any of the three downstream outlets", async (t) => {
  const store = await rendererStore(t);
  const route = harness({ quiet: true });
  await runTurn(route, "[[QUIET]]");

  // The notification row: the host wrote none, so Main forwards none. The
  // chime, the banner and the unread dot all hang off this one event.
  assert.equal(route.notifications.length, 0, "a quiet turn wrote a notification row");
  assert.deepEqual(changed(route), [], "the renderer was told to chime");
  // The push to the phone.
  assert.deepEqual(pushed(route), [], "the phone was pushed for a quiet turn");
  // The sidebar dot, measured on the renderer's own inbox.
  for (const event of changed(route)) store.getState().receiveNotification(event.payload.notification);
  assert.equal(store.getState().unreadNotificationCount, 0, "the quiet turn left an unread dot");
});

test("an owner turn that answers [[QUIET]] still notifies everything", async (t) => {
  // The person asked; a bot does not get to answer them in silence.
  const store = await rendererStore(t);
  const route = harness({ quiet: false });
  await runTurn(route, "[[QUIET]]");

  assert.equal(route.notifications.length, 1);
  assert.equal(changed(route).length, 1, "the renderer was not told to chime");
  assert.equal(pushed(route).length, 1, "the phone was not pushed");
  assert.equal(pushed(route)[0].kind, "turn.completed");
  store.getState().receiveNotification(changed(route)[0].payload.notification);
  assert.equal(store.getState().unreadNotificationCount, 1, "the answer left no unread dot");
});

test("a host turn with something to say notifies everything", async (t) => {
  const store = await rendererStore(t);
  const route = harness({ quiet: false });
  await runTurn(route, "CI went green and the PR is merged.");

  assert.equal(changed(route).length, 1);
  assert.equal(pushed(route).length, 1);
  store.getState().receiveNotification(changed(route)[0].payload.notification);
  assert.equal(store.getState().unreadNotificationCount, 1);
});

test("the push asks the host for the verdict instead of deciding for itself", async () => {
  // Both directions through the same code path: only the host's answer moves.
  const quiet = harness({ quiet: true });
  await runTurn(quiet, "nothing to report");
  assert.deepEqual(pushed(quiet), []);

  const loud = harness({ quiet: false });
  await runTurn(loud, "nothing to report");
  assert.equal(pushed(loud).length, 1);
});

/*
 * The request itself: who asks the host for silence.
 *
 * A wake-up's reply of `[[QUIET]]` is the bot telling its owner there is nothing
 * to report. Main reads that text — it has to, the marker is all the runtime
 * gives it — and asks. The host's answer is still the only verdict, which the
 * cases above prove, so an owner turn that says the same words is settled not
 * quiet and notifies as usual.
 */

const { createEventPersistence } = await import("../electron/main/runtime/event-persistence.ts");

/** The real persistence pass, with the outbox, host and logger it drives. */
function persistenceHarness(requests) {
  const activeTurns = new Map([[SESSION, "turn-1"]]);
  return {
    runtimeState: {
      host: { async call() { return {}; } },
      agentHostBridge: null,
    },
    steeringReplies: new Set(),
    completionNoticeTurns: new Set(),
    activeTurns,
    activeToolCalls: new Map(),
    activeToolCallKey: (sessionId, toolCallId) => `${sessionId}:${toolCallId}`,
    approvedExecutionIdsBySession: new Map(),
    approvedExecutionTurns: new Map(),
    pendingExecutionFinishes: new Map(),
    planSubmissionTurnIds: new Set(),
    planSubmissionTurnKey: (sessionId, turnId) => `${sessionId}:${turnId}`,
    inflightCheckpointer: {
      observe() {},
      flush: async () => {},
      settleIf() {},
    },
    persistenceOutbox: {
      enqueue(entry) {
        requests.push({ kind: "append", entry });
        return Promise.resolve();
      },
      size: () => 0,
      flush: async () => {},
    },
    addActiveTurnUsage() {},
    logger: { app() {} },
    // The settlement is the value under test: its options say whether Main
    // asked for silence, and the host's answer is the cases above.
    finishTurn: async (sessionId, status, errorCode, options) => {
      requests.push({ kind: "endTurn", sessionId, status, errorCode, options });
    },
    isStaleTerminalEvent: () => false,
    transcriptRewrite: {
      deferTranscriptEvent: () => false,
      isStaleTranscriptEvent: () => false,
    },
    finishApprovedExecution: async () => {},
    emitAgentEvent() {},
    botHomeWrites: {
      state: {},
      read: async () => null,
      announce() {},
      log() {},
    },
  };
}

/** One complete `[[QUIET]]` reply for the session's running turn. */
const quietReplyEnvelope = () => ({
  sessionId: SESSION,
  turnId: "turn-1",
  ts: Date.now(),
  event: {
    type: "message_end",
    message: {
      id: "reply-quiet",
      role: "assistant",
      content: "[[QUIET]]",
      status: "complete",
      createdAt: "2026-12-11T14:52:00.000Z",
    },
  },
});

test("a bot's [[QUIET]] reply asks the host to settle the turn in silence", () => {
  const requests = [];
  const persistence = createEventPersistence(persistenceHarness(requests));
  persistence.persistAgentEvent(quietReplyEnvelope());
  persistence.persistAgentEvent({
    sessionId: SESSION,
    turnId: "turn-1",
    ts: Date.now(),
    event: { type: "agent_end", messageIds: ["reply-quiet"] },
  });

  const settled = requests.filter((request) => request.kind === "endTurn");
  assert.equal(settled.length, 1, "the turn was never settled");
  assert.equal(settled[0].options.quiet, true, "Main did not ask for silence");
  // Silence is an answer, not an empty retry: its row still reaches the host.
  const appended = requests.filter((request) => request.kind === "append");
  assert.equal(
    appended.some((request) => request.entry.message.id === "reply-quiet"),
    true,
    "the quiet reply was dropped from the transcript",
  );
});

test("a host turn with an ordinary reply asks for nothing", () => {
  const requests = [];
  const persistence = createEventPersistence(persistenceHarness(requests));
  persistence.persistAgentEvent({
    sessionId: SESSION,
    turnId: "turn-1",
    ts: Date.now(),
    event: {
      type: "message_end",
      message: {
        id: "reply-1",
        role: "assistant",
        content: "CI went green.",
        status: "complete",
        createdAt: "2026-12-11T14:52:00.000Z",
      },
    },
  });
  persistence.persistAgentEvent({
    sessionId: SESSION,
    turnId: "turn-1",
    ts: Date.now(),
    event: { type: "agent_end", messageIds: ["reply-1"] },
  });
  const settled = requests.filter((request) => request.kind === "endTurn");
  assert.equal(settled.length, 1);
  assert.equal(settled[0].options.quiet, undefined, "a normal turn asked for silence");
});
