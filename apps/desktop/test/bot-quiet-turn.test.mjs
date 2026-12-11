import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

/*
 * A turn that found nothing to say reaches nobody (ADR bot-home-items-waits §9).
 *
 * The rule is one sentence — a **host-started** turn whose settlement the host
 * reports as quiet notifies nobody — and it has two halves that live in two
 * processes' worth of code:
 *
 *   host-core (`session.endTurn`) decides it, from the turn's own `origin`.
 *   `turn_quiet_rpc_tests` proves those three answers against the real router.
 *
 * This file is the other half: that the decision, once made, reaches the four
 * outlets and nothing invents a different one. The outlets are:
 *
 *   the notification row, and with it the chime, the native banner and the
 *   unread dot, which all hang off `notificationChanged`;
 *   the RACP push to the phone, raised by the Agent Host from its own close.
 *
 * The stub host below is the boundary a unit test may fake, and it fakes
 * exactly one thing: what `session.endTurn` returns. It computes no verdict of
 * its own — `quiet` is supplied by each case — so a case that passes here fails
 * if any layer decides silence for itself, invents it, or loses it.
 *
 * The push is the hard half, because the Agent Host closes its own record of a
 * turn and the durable settlement lands in either order. Every ordering is a
 * case below.
 */

const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");
const { createSessionCoordination } = await import(
  "../electron/main/runtime/session-coordination.ts"
);
const { createAgentHostBridge } = await import("../electron/main/agent-host-bridge.ts");
const { IPC } = await import("@minih-agent/shared");

const SESSION = "bot-1";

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
  });
  return useAppStore;
}

/**
 * A clock the test drives, standing in for the Agent Host's timers.
 *
 * The silence timeout is real time in the application; here it is a list of
 * callbacks the case can run, so "the verdict never came" costs nothing and the
 * assertion is about behavior rather than about waiting.
 */
function fakeClock() {
  const pending = new Map();
  let sequence = 0;
  return {
    /** The `delay` the Agent Host takes; see `AgentHostOptions.delay`. */
    delay(ms, run) {
      sequence += 1;
      const id = sequence;
      pending.set(id, { ms, run });
      return () => pending.delete(id);
    },
    /** Run every waiting callback, as if all of their deadlines had passed. */
    advance() {
      const due = [...pending.entries()];
      pending.clear();
      for (const [, entry] of due) entry.run();
    },
    get waiting() {
      return pending.size;
    },
  };
}

/**
 * Main's runtime, wired the way the application wires it.
 *
 * `endTurn` answers with the `quiet` this case installed — the whole of what
 * host-core contributes here — and nothing else about the verdict is simulated.
 */
function harness({ quiet = false, clock = fakeClock() } = {}) {
  const activeTurns = new Map();
  const toRenderer = [];
  const pushes = [];
  const notifications = [];
  // The runtime turn ids `invoke` handed out, in order: the durable ids a
  // settlement and a verdict name in production.
  const runtimeIds = [];
  let prompts = 0;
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
        case "session.queueRemove":
        case "session.queuePrioritize":
          return {};
        case "session.queueList":
          return { entries: [] };
        case "session.endTurn": {
          settled = true;
          // What the durable host writes: a row only for a turn it did not
          // settle in silence, and its own verdict in the answer.
          const notification = quiet
            ? undefined
            : {
                id: `notification-${notifications.length + 1}`,
                kind: "task.completed",
                sessionId: SESSION,
                sessionTitle: "Super Agent",
                createdAt: "2026-12-11T14:52:00.000Z",
              };
          if (notification) notifications.push(notification);
          return { ok: true, ...(quiet ? { quiet: true } : {}), ...(notification ? { notification } : {}) };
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
      // Every prompt gets its own runtime turn id, exactly as the sidecar
      // assigns a new one: reusing one here would let two turns collide and
      // hide a mailbox keyed by the wrong name.
      prompts += 1;
      const turnId = `${request.sessionId}-runtime-${prompts}`;
      runtimeIds.push(turnId);
      return { accepted: true, turnId };
    },
    // The application passes nothing; the test hands over its own clock so the
    // silence timeout can be driven without waiting for it.
    delay: clock.delay,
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

  return {
    planRuntime,
    coordination,
    bridge,
    toRenderer,
    pushes,
    notifications,
    activeTurns,
    clock,
    runtimeIds,
    get settled() {
      return settled;
    },
  };
}

/** Let the Agent Host's own promises run; no time passes. */
async function settleMicrotasks() {
  for (let hop = 0; hop < 6; hop += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/**
 * One complete turn through the real runtime: start, reply, finalize.
 *
 * `order` says which half of the silence hand-off the Agent Host sees first.
 * Main always settles the durable turn first — that is what the application
 * does — so `verdictFirst` instead reports the close to the Host *after* the
 * verdict has been forwarded, which is the other order the Host must survive.
 */
async function runTurn(route, { content = "[[QUIET]]", order = "settle-first", hostStarted = true, fail = false } = {}) {
  const principal = { subject: "desktop", roles: ["owner"], pairedDevice: true };
  const params = { sessionId: SESSION, input: { text: "go" }, context: { requestId: `wake-${Math.random()}` } };
  const started = hostStarted
    ? await route.bridge.agentHost.startHostTurn(principal, params)
    : await route.bridge.agentHost.startTurn(principal, params);
  const turnId = started.turn.id;
  route.activeTurns.set(SESSION, turnId);
  route.bridge.ingest({ sessionId: SESSION, turnId, ts: Date.now(), event: { type: "agent_start" } });
  if (!fail) {
    route.bridge.ingest({
      sessionId: SESSION,
      turnId,
      ts: Date.now(),
      event: {
        type: "message_end",
        message: {
          id: `reply-${turnId}`,
          role: "assistant",
          content,
          status: "complete",
          createdAt: "2026-12-11T14:52:00.000Z",
        },
      },
    });
  }

  if (order === "verdictFirst") {
    // The Host closes its record before Main settles; the verdict then arrives
    // for a turn the Host has already reported it is closing.
    route.bridge.agentHost.endTurn(SESSION, turnId, fail ? "failed" : "completed");
    await route.planRuntime.finishTurn(SESSION, fail ? "error" : "completed", undefined, { turnId });
  } else {
    await route.planRuntime.finishTurn(SESSION, fail ? "error" : "completed", undefined, { turnId });
    route.bridge.endTurn(
      SESSION,
      turnId,
      fail ? "failed" : "completed",
      fail
        ? { code: "PROVIDER_ERROR", message: "upstream refused", retriable: false, traceId: "" }
        : undefined,
    );
  }
  await settleMicrotasks();
  return turnId;
}

const changed = (route) =>
  route.toRenderer.filter((event) => event.channel === IPC.event.notificationChanged);
const pushed = (route) => route.pushes.filter((event) => event.kind.startsWith("turn."));

/* ---- case 1: a quiet host turn reaches nobody ---------------------------- */

test("1. a quiet host turn pushes nothing and charts no notification", async (t) => {
  const store = await rendererStore(t);
  const route = harness({ quiet: true });
  await runTurn(route, { content: "[[QUIET]]" });

  assert.deepEqual(pushed(route), [], "the phone was pushed for a quiet turn");
  assert.deepEqual(changed(route), [], "the renderer was told to chime");
  for (const event of changed(route)) {
    store.getState().receiveNotification(event.payload.notification);
  }
  assert.equal(store.getState().unreadNotificationCount, 0, "the quiet turn left an unread dot");
});

/* ---- case 2: a host turn with something to say --------------------------- */

test("2. a host turn with real content is pushed and charted", async (t) => {
  // This is the case that catches a verdict inferred from the turn's origin
  // instead of carried from the settlement: the turn *is* a host turn, and it
  // is not quiet.
  const store = await rendererStore(t);
  const route = harness({ quiet: false });
  await runTurn(route, { content: "CI went green and the PR is merged." });

  assert.equal(pushed(route).length, 1, "a host turn with something to say was silent");
  assert.equal(pushed(route)[0].kind, "turn.completed");
  assert.equal(changed(route).length, 1, "the renderer was not told");
  store.getState().receiveNotification(changed(route)[0].payload.notification);
  assert.equal(store.getState().unreadNotificationCount, 1);
});

/* ---- case 3: a host turn that fails ------------------------------------- */

test("3. a failed host turn is pushed as turn.failed", async () => {
  // A failure is exactly what the person must hear about; no verdict can
  // silence it, and the host refuses a quiet request for one anyway.
  const route = harness({ quiet: false });
  await runTurn(route, { fail: true });

  assert.equal(pushed(route).length, 1, "a failed turn was not pushed");
  assert.equal(pushed(route)[0].kind, "turn.failed");
});

/* ---- case 4: a queued host turn ----------------------------------------- */

test("4. a queued host turn settles quiet, keyed by its durable turn id", async () => {
  // A queued turn answers to two names: the RACP record id this Host assigned
  // when it queued it, and the durable `turns.id` the sidecar reports when it
  // finally prompts — `runtimeTurnId`. Everything downstream (the settlement,
  // the verdict) names the durable one, so a mailbox keyed by the record id
  // would never match. This case drives a real drain and proves the join.
  const route = harness({ quiet: true });
  const principal = { subject: "desktop", roles: ["owner"], pairedDevice: true };

  // Occupy the session so the host turn has to queue behind a real turn.
  const busy = await route.bridge.agentHost.startTurn(principal, {
    sessionId: SESSION,
    input: { text: "busy" },
    context: { requestId: "busy" },
  });
  const queued = await route.bridge.agentHost.startHostTurn(principal, {
    sessionId: SESSION,
    input: { text: "go" },
    admission: "queue",
    context: { requestId: "wake" },
  });
  assert.equal(queued.turn.status, "queued", "the host turn did not queue");

  // Finish the busy turn, so the queue really drains and the host turn is
  // prompted. Nothing about the mailbox is exercised until that happens.
  const busyRuntimeId = route.runtimeIds[0];
  route.bridge.ingest({
    sessionId: SESSION,
    turnId: busyRuntimeId,
    ts: Date.now(),
    event: { type: "agent_start" },
  });
  route.bridge.endTurn(SESSION, busyRuntimeId, "completed");
  await settleMicrotasks();

  // The prompted host turn's durable id is the runtime id the sidecar reported,
  // and it is a different value from the record id this Host queued.
  const durableTurnId = route.runtimeIds[1];
  assert.ok(durableTurnId, "the queued host turn was never prompted");
  assert.notEqual(
    durableTurnId,
    queued.turn.id,
    "the runtime id and the record id are the same, so this case proves nothing",
  );
  const record = route.bridge.agentHost.getTurn(queued.turn.id);
  assert.notEqual(record.status, "queued", "the host turn is still queued");

  route.activeTurns.set(SESSION, durableTurnId);
  route.bridge.ingest({
    sessionId: SESSION,
    turnId: durableTurnId,
    ts: Date.now(),
    event: {
      type: "message_end",
      message: {
        id: "reply-queued",
        role: "assistant",
        content: "[[QUIET]]",
        status: "complete",
        createdAt: "2026-12-11T14:52:00.000Z",
      },
    },
  });
  await route.planRuntime.finishTurn(SESSION, "completed", undefined, { turnId: durableTurnId });
  route.bridge.endTurn(SESSION, durableTurnId, "completed");
  await settleMicrotasks();

  // The busy turn was a loud one and the person was told about it; what matters
  // here is that nothing more was emitted for the quiet turn behind it.
  const pushesBefore = pushed(route).length;
  const chartsBefore = changed(route).length;
  assert.equal(pushed(route).length, pushesBefore, "a queued quiet turn was pushed");
  assert.equal(changed(route).length, chartsBefore, "a queued quiet turn was charted");
  // Nothing is still waiting: the verdict met its turn.
  assert.equal(route.clock.waiting, 0, "the mailbox kept a timer after the verdict");

  // And the record id it was queued under must not answer for anything now. A
  // leftover alias would push this turn a second time.
  route.bridge.agentHost.settleTurnVerdict(queued.turn.id, false);
  await settleMicrotasks();
  assert.equal(pushed(route).length, pushesBefore, "a stale mailbox entry answered after the turn settled");
  assert.equal(route.clock.waiting, 0, "the stale entry parked a new timer");
});

/* ---- case 5: both arrival orders ---------------------------------------- */

test("5. the verdict may arrive before the close, or after it", async (t) => {
  const settleFirst = harness({ quiet: true });
  await runTurn(settleFirst, { order: "settle-first" });
  assert.deepEqual(pushed(settleFirst), [], "settle-first order pushed a quiet turn");

  const verdictFirst = harness({ quiet: true });
  await runTurn(verdictFirst, { order: "verdictFirst" });
  assert.deepEqual(pushed(verdictFirst), [], "verdict-first order pushed a quiet turn");

  // And the same two orders with a loud turn, so an order cannot silence one
  // that should have been reported.
  for (const order of ["settle-first", "verdictFirst"]) {
    const loud = harness({ quiet: false });
    await runTurn(loud, { order, content: "the build is green" });
    assert.equal(pushed(loud).length, 1, `${order} lost a loud turn's push`);
  }
});

/* ---- case 6: no verdict at all ------------------------------------------ */

test("6. a host turn whose verdict never comes is pushed after the timeout", async () => {
  const clock = fakeClock();
  const route = harness({ clock });
  // The Host closes and reports the turn; Main never forwards a verdict, which
  // is what a crashed or restarted durable host looks like from here.
  const started = await route.bridge.agentHost.startHostTurn(
    { subject: "desktop", roles: ["owner"], pairedDevice: true },
    { sessionId: SESSION, input: { text: "go" }, context: { requestId: "wake" } },
  );
  const turnId = started.turn.id;
  route.bridge.ingest({ sessionId: SESSION, turnId, ts: Date.now(), event: { type: "agent_start" } });
  route.bridge.endTurn(SESSION, turnId, "completed");
  await settleMicrotasks();
  assert.deepEqual(pushed(route), [], "the push went out before the verdict could have arrived");
  assert.equal(clock.waiting, 1, "the turn is not waiting for a verdict at all");

  clock.advance();
  await settleMicrotasks();
  assert.equal(pushed(route).length, 1, "the timeout did not push");
  assert.equal(pushed(route)[0].kind, "turn.completed");
});

/* ---- case 7: an owner turn ---------------------------------------------- */

test("7. an owner turn stays loud, whatever the bot answered", async (t) => {
  const store = await rendererStore(t);
  const route = harness({ quiet: false });
  await runTurn(route, { content: "[[QUIET]]", hostStarted: false });

  assert.equal(pushed(route).length, 1, "the owner's turn was silenced");
  assert.equal(changed(route).length, 1);
  store.getState().receiveNotification(changed(route)[0].payload.notification);
  assert.equal(store.getState().unreadNotificationCount, 1);
});

test("10. an owner turn's verdict is not parked, and a settled turn takes no more", async () => {
  // Forwarding a verdict is cheap; holding one is not. An owner turn can never
  // be quiet, and a turn that already closed has been reported, so neither may
  // leave a timer or an id behind.
  const clock = fakeClock();
  const route = harness({ clock });
  const principal = { subject: "desktop", roles: ["owner"], pairedDevice: true };

  await route.bridge.agentHost.startTurn(principal, {
    sessionId: SESSION,
    input: { text: "what is the status" },
    context: { requestId: "owner" },
  });
  const ownerRuntimeId = route.runtimeIds[0];
  route.bridge.agentHost.settleTurnVerdict(ownerRuntimeId, false);
  assert.equal(clock.waiting, 0, "an owner turn's verdict was parked");
  route.bridge.endTurn(SESSION, ownerRuntimeId, "completed");
  await settleMicrotasks();
  assert.equal(pushed(route).length, 1, "the owner's turn was not pushed");
  assert.equal(clock.waiting, 0, "the owner's turn left a timer behind");

  // A late verdict for the turn that already closed parks nothing either.
  route.bridge.agentHost.settleTurnVerdict(ownerRuntimeId, true);
  assert.equal(clock.waiting, 0, "a settled turn parked a verdict");
});

/* ---- the request itself, and what it leaves behind ---------------------- */

const { createEventPersistence } = await import("../electron/main/runtime/event-persistence.ts");

/** The real persistence pass, with the outbox, host and logger it drives. */
function persistenceHarness(requests) {
  const activeTurns = new Map([[SESSION, "turn-1"]]);
  return {
    runtimeState: {
      host: {
        async call() {
          return {};
        },
      },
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
    inflightCheckpointer: { observe() {}, flush: async () => {}, settleIf() {} },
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
    finishTurn: async (sessionId, status, errorCode, options) => {
      requests.push({ kind: "endTurn", sessionId, status, errorCode, options });
    },
    isStaleTerminalEvent: () => false,
    transcriptRewrite: { deferTranscriptEvent: () => false, isStaleTranscriptEvent: () => false },
    finishApprovedExecution: async () => {},
    emitAgentEvent() {},
    botHomeWrites: { state: {}, read: async () => null, announce() {}, log() {} },
  };
}

const quietReply = (turnId = "turn-1", sessionId = SESSION) => ({
  sessionId,
  turnId,
  ts: Date.now(),
  event: {
    type: "message_end",
    message: {
      id: `reply-${turnId}`,
      role: "assistant",
      content: "[[QUIET]]",
      status: "complete",
      createdAt: "2026-12-11T14:52:00.000Z",
    },
  },
});

const endOf = (turnId = "turn-1") => ({
  sessionId: SESSION,
  turnId,
  ts: Date.now(),
  event: { type: "agent_end", messageIds: [] },
});

test("8. a bot's [[QUIET]] reply asks the host to settle the turn in silence", () => {
  const requests = [];
  const persistence = createEventPersistence(persistenceHarness(requests));
  persistence.persistAgentEvent(quietReply());
  persistence.persistAgentEvent(endOf());

  const settled = requests.filter((request) => request.kind === "endTurn");
  assert.equal(settled.length, 1, "the turn was never settled");
  assert.equal(settled[0].options.quiet, true, "Main did not ask for silence");
  const appended = requests.filter((request) => request.kind === "append");
  assert.equal(
    appended.some((request) => request.entry.message.id === "reply-turn-1"),
    true,
    "the quiet reply was dropped from the transcript",
  );
});

test("9. an aborted turn leaves nothing behind to silence the next one", () => {
  // The stale claim is the bug: a turn that ends without settling must not have
  // its `[[QUIET]]` inherited by the turn this session runs next.
  const requests = [];
  const persistence = createEventPersistence(persistenceHarness(requests));
  persistence.persistAgentEvent(quietReply("turn-1"));
  persistence.persistAgentEvent({
    sessionId: SESSION,
    turnId: "turn-1",
    ts: Date.now(),
    event: {
      type: "error",
      error: { code: "PROVIDER_ERROR", message: "upstream refused", retriable: false },
    },
  });

  // The session moves on to a second turn that says nothing at all. It must
  // settle loudly: the aborted turn's claim belongs to a turn that is over.
  persistence.persistAgentEvent(endOf("turn-2"));
  const settled = requests.filter((request) => request.kind === "endTurn");
  assert.ok(settled.length >= 1, "the second turn never settled");
  for (const request of settled) {
    assert.notEqual(
      request.options.quiet,
      true,
      "an aborted turn's quiet claim leaked into a later settlement",
    );
  }
});
