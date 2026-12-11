import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";
import { IPC } from "@minih-agent/shared";

/*
 * Who typed the words of a turn that Main started (`origin`, ADR
 * bot-home-items-waits §7).
 *
 * The permission ceiling itself is host-core's, and `bot_items_dispatch_tests`
 * proves it against the task session's real row: `turns.origin = 'host'` makes
 * `botItems.startWorker` write `ask`, `NULL` and "no running turn" do too, and
 * only `'owner'` leaves the bot's own ceiling in force.
 *
 * What only this side can prove is that the fact reaches the host at all. It has
 * to survive four hand-offs:
 *
 *   the mail runner  → `startHostTurn` (a method, not a request field)
 *   the Host queue   → `session.queuePush` / `session.queueList` persist it
 *   the runtime port → the prompt payload carries Main's own symbol
 *   the prompt handler → `session.beginTurn` receives `host`
 *
 * Before this, Main kept the origin in a map keyed by the Agent Host's queue id
 * while a tool call carried the durable turn id, so the lookup missed and the
 * dispatcher fell back to `owner` — a failure that opened the ceiling. So each
 * case here fails if any one hand-off stops carrying the value, and the last
 * case proves the renderer cannot inject it: the handler computes the origin
 * from its own mark and ignores whatever a client sends.
 *
 * Everything below is the production code: the real `AgentHost`, the real
 * `agent-host-bridge`, the real item-mail runner and the real `agentPrompt`
 * handler. Only the host RPC, the sidecar and the model are fixtures, which are
 * the boundaries a unit test may stand in for.
 */

async function productionServer(t) {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(async () => {
    await server.close();
  });
  return server;
}

const BOT = "bot-1";

/**
 * A host that behaves like host-core for the four things this file reads: the
 * durable turn row, the persisted queue, the item mail, and the session row.
 *
 * The queue is a real ordered list, so a value dropped by the queue store is a
 * value the test cannot see later — which is the point.
 */
function createHost() {
  const turns = [];
  const queue = [];
  const sentMail = [];
  let queueSequence = 0;
  const host = {
    turns,
    queue,
    sentMail,
    calls: [],
    async call(method, params = {}) {
      host.calls.push({ method, params });
      switch (method) {
        case "settings.get":
          return {};
        case "session.get":
          return {
            session: {
              id: params.id,
              title: "Repo steward",
              projectPath: "/repo/device-relay",
              mode: "agent",
              permissionMode: "auto",
              role: "bot",
              botProfile: { name: "Repo steward", firstRunAt: "2026-12-01T00:00:00.000Z" },
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
              messages: [],
            },
          };
        case "session.beginTurn":
          turns.push({ sessionId: params.sessionId, origin: params.origin ?? null });
          return { turnId: `durable-turn-${turns.length}` };
        case "session.appendMessage":
          return {};
        case "session.recordUsage":
          return {};
        case "session.queuePush": {
          queueSequence += 1;
          queue.push({
            id: params.id,
            sessionId: params.sessionId,
            principal: params.principal,
            ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
            inputHash: params.inputHash,
            content: params.content,
            permissionMode: params.permissionMode,
            position: queueSequence,
            ...(params.origin ? { origin: params.origin } : {}),
            createdAt: "2026-12-11T09:00:00.000Z",
          });
          return { entry: queue.at(-1) };
        }
        case "session.queueList":
          return { entries: queue.filter((entry) => !params.sessionId || entry.sessionId === params.sessionId) };
        case "session.queueRemove": {
          const index = queue.findIndex((entry) => entry.id === params.id);
          if (index >= 0) queue.splice(index, 1);
          return { removed: index >= 0 };
        }
        case "session.queuePrioritize":
          return {};
        case "session.queueReorder":
          return { moved: false };
        case "botItems.mail.owed":
          return {
            batches: [
              {
                botSessionId: BOT,
                lines: [{ number: 3, title: "Ship the relay", kind: "task_stage", actor: "host", stage: "person/accept" }],
                eventIds: [7],
              },
            ],
          };
        case "botWaits.mail.owed":
          return { batches: [] };
        case "botWaits.mail.sent":
          return { settled: 0 };
        case "botItems.mail.sent":
          sentMail.push(...(params.eventIds ?? []));
          return { settled: (params.eventIds ?? []).length };
        case "permissions.pending":
          return { requests: [] };
        default:
          throw new Error(`unexpected Host RPC: ${method}`);
      }
    },
  };
  return host;
}

async function createHarness(t, { busy = false } = {}) {
  const server = await productionServer(t);
  const { createAgentHostBridge, DESKTOP_PRINCIPAL } = await server.ssrLoadModule(
    "/electron/main/agent-host-bridge.ts",
  );
  const busyState = { busy };
  const { registerAgentIpc } = await server.ssrLoadModule("/electron/main/ipc/agent-ipc.ts");
  const { createBotItemsWiring } = await server.ssrLoadModule(
    "/electron/main/runtime/bot-items-wiring.ts",
  );

  const host = createHost();
  const registered = new Map();
  const prompts = [];
  let runtimeTurn = 0;
  let bridge;

  registerAgentIpc({
    registrar: { handle: (channel, handler) => registered.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => ({
      setProjectInstructionRoot() {},
      clearProjectInstructionRoot() {},
      clearVendorAuthBindings() {},
      async call(method) {
        if (method === "agent.prompt") return { accepted: true, turnId: `runtime-turn-${++runtimeTurn}` };
        if (method === "agent.abort") return { ok: true, aborted: true };
        throw new Error(`unexpected sidecar RPC: ${method}`);
      },
    }),
    getAgentHostBridge: () => bridge ?? null,
    logger: { app() {} },
    agentExtensions: { cancelPrompts() {} },
    cancelSessionTools() {},
    persistenceOutbox: { async flush() {} },
    dataDir: "/tmp/pi-bot-turn-origin-fixture",
    activeTurns: new Map(),
    completionNoticeTurns: new Set(),
    isTurnDispatchable: () => true,
    activeTurnUsages: new Map(),
    recordTurnStart() {},
    approvedExecutionIdsBySession: new Map(),
    claimedExecutionSessions: new Map(),
    async resolveAgentRuntimeLaunch(_id, session) {
      return {
        providerId: "fixture-provider",
        modelId: "fixture-model",
        projectPath: session.projectPath,
        sidecarParams: { provider: { modelConfig: { input: ["text"] } } },
      };
    },
    async acquireSessionOperation() {
      return () => {};
    },
    async finishTurn() {},
    lockAbortReason() {},
    async finishApprovedExecution() {},
    async dispatchApprovedPlan() {},
    async dispatchExecutionForProposal() {},
    emitAgentEvent() {},
    setNotificationViewingSessionId() {},
    async optionalWorkspaceRoot() {
      return null;
    },
    composerCommandService: { async buildComposerCommands() { return []; } },
    async loadComposerTemplatesCached() {
      return [];
    },
  });

  bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    isSessionBusy: () => busyState.busy,
    log() {},
    async invoke(channel, args) {
      if (channel === IPC.invoke.agentPrompt) prompts.push(args[0]);
      const handler = registered.get(channel);
      assert.equal(typeof handler, "function", `the registered handler must serve ${channel}`);
      return handler(...args);
    },
  });

  const wiring = createBotItemsWiring({
    runtimeState: { agentHostBridge: bridge },
    logger: { app() {} },
    host: { call: (method, params) => host.call(method, params) },
    projects: async () => [],
    definitions: async () => [],
    announce: () => {},
  });

  t.after(() => bridge.dispose());

  return {
    host,
    prompts,
    bridge,
    wiring,
    desktopPrincipal: DESKTOP_PRINCIPAL,
    /** The owner's turn ended: the session is free and the queue may drain. */
    releaseBusy() {
      busyState.busy = false;
    },
    /** One item-mail drain: the whole production path from ledger to turn. */
    async deliverMail() {
      wiring.drainMail();
      return wiring.mailSettled();
    },
    /** The agentPrompt handler, as the renderer calls it. */
    rendererPrompt(request) {
      const handler = registered.get(IPC.invoke.agentPrompt);
      return handler(request);
    },
  };
}

const hostOrigins = (host) => host.turns.map((turn) => turn.origin);

test("item mail opens a turn the host records as its own", async (t) => {
  const h = await createHarness(t);
  const drained = await h.deliverMail();

  assert.equal(drained.delivered, 1);
  assert.deepEqual(hostOrigins(h.host), ["host"]);
  assert.deepEqual(h.host.sentMail, [7], "the message is marked sent once it opened a turn");
});

test("a renderer prompt is the owner's turn, whatever the payload claims", async (t) => {
  const h = await createHarness(t);
  await h.rendererPrompt({
    sessionId: BOT,
    content: "check the relay",
    messageId: "message-1",
    // A client trying to pass itself off as the host. The handler ignores it.
    origin: "host",
  });

  assert.deepEqual(hostOrigins(h.host), ["owner"]);
  assert.deepEqual(h.prompts, [], "no Host prompt was involved in a renderer send");
});

test("a host turn queued behind a busy session keeps its origin through the queue", async (t) => {
  const h = await createHarness(t, { busy: true });
  await h.deliverMail();

  // Queued, not started: the host holds the entry with the origin on its row.
  assert.deepEqual(hostOrigins(h.host), []);
  assert.deepEqual(
    h.host.queue.map((entry) => entry.origin),
    ["host"],
    "the persisted queue row carries the origin",
  );

  // The owner's turn ends and a controller attaches — production's resume — so
  // the queue drains and the host turn starts as one.
  h.releaseBusy();
  await h.bridge.agentHost.attach(h.desktopPrincipal, { sessionId: BOT });
  await settleUntil(() => h.host.turns.length > 0, "the queued host turn starts");
  assert.equal(h.host.turns[0].origin, "host");
});

test("a restored queue keeps the origin it was enqueued with", async (t) => {
  const h = await createHarness(t);
  // What host-core has on disk after a restart: one host turn nobody delivered yet.
  h.host.queue.push({
    id: "turn-restored",
    sessionId: BOT,
    principal: "desktop",
    inputHash: "hash",
    content: "Item 3 changed: the relay test passed.",
    permissionMode: "ask",
    position: 1,
    origin: "host",
    createdAt: "2026-12-11T08:00:00.000Z",
  });

  await h.bridge.agentHost.start();
  await h.bridge.agentHost.attach(h.desktopPrincipal, { sessionId: BOT });

  await settleUntil(() => h.host.turns.length > 0, "the restored host turn starts");
  assert.equal(h.host.turns[0].origin, "host");
});
async function settleUntil(predicate, message) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(predicate(), message);
}