import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import test from "node:test";
import ts from "typescript";

// Same loader as session-collaboration-ipc.test.mjs: transpile the Electron-main
// module to CommonJS and inject its value imports.
function load(relative, imports) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected session collaboration dependency: ${id}`);
    return imports[id];
  }, module.exports, module);
  return module.exports;
}

// The real model helpers, not a stub: the opt-in flag has to survive the whole
// way from `providers.list` through the plugin model list into the spawn
// decision, and a hand-written stub would prove only the last step.
const pluginAgentComplete = load("../electron/main/plugin-agent-complete.ts", {
  "@minih-agent/agent-runtime": await import("@minih-agent/agent-runtime"),
  "@minih-agent/shared": await import("@minih-agent/shared"),
});

// The real resolver, not a stub: the priority chain (model → role pin →
// session-creation model) and the refusals are what the create path is
// (ADR session-create-model-and-role).
const sessionCreateTarget = load("../electron/main/services/session-create-target.ts", {
  "@minih-agent/shared": await import("@minih-agent/shared"),
  "@minih-agent/agent-runtime": await import("@minih-agent/agent-runtime"),
  "../plugin-agent-complete": pluginAgentComplete,
});

const { createSessionCollaborationService } = load("../electron/main/services/session-collaboration.ts", {
  "node:crypto": crypto,
  // The real shared helpers, not a stub: the model-identity comparison that
  // decides whether the configured session creation model still resolves has
  // to survive the whole way from the picker's binding into the create call.
  "@minih-agent/shared": await import("@minih-agent/shared"),
  "../agent-host-bridge": { DESKTOP_PRINCIPAL: { kind: "desktop" } },
  "../plugin-agent-complete": pluginAgentComplete,
  "./session-create-target": sessionCreateTarget,
  // The steward's task board (employee mode 0.5 slice 3): pure derivations over
  // `task.list` + `bot.list`, so it loads with no host at all.
  "./task-status": load("../electron/main/services/task-status.ts", {
    "@minih-agent/shared": await import("@minih-agent/shared"),
  }),
});

function createHost(name, respond = () => ({})) {
  const calls = [];
  return {
    name,
    calls,
    async call(method, params) {
      calls.push({ method, params });
      return respond(method, params);
    },
  };
}

function methodCalls(host, method) {
  return host.calls.filter((entry) => entry.method === method);
}

function sessionMessage(overrides = {}) {
  return {
    id: "message-1",
    pluginId: "demo-plugin",
    sourceSessionId: "source-session",
    targetSessionId: "target-session",
    content: "Please review the diff",
    kind: "message",
    status: "queued",
    ...overrides,
  };
}

function createService(overrides = {}) {
  const logs = [];
  const changes = [];
  const deps = {
    getHost: overrides.getHost ?? (() => overrides.host ?? null),
    getSidecar: () => (overrides.sidecar === undefined ? {} : overrides.sidecar),
    getBridge: () => overrides.bridge ?? null,
    getActiveTurn: (sessionId) => (overrides.activeTurns ?? {})[sessionId],
    flushTranscript: overrides.flushTranscript ?? (async () => true),
    isPluginLoaded: () => overrides.pluginLoaded ?? true,
    isQuitting: () => overrides.quitting ?? false,
    // A double with no role catalog offers none: `agent` is then refused, which
    // is the safe direction for a test that does not care about roles.
    ...(overrides.subagentDefinitions
      ? { subagentDefinitions: overrides.subagentDefinitions }
      : {}),
    onChanged: () => changes.push({}),
    log: (message, data) => logs.push({ message, data }),
  };
  return { service: createSessionCollaborationService(deps), logs, changes };
}

function invokeSessionSend(service, args) {
  return service.invoke({
    operation: "session/collaboration/send",
    source: "plugin",
    args: [args],
    pluginContext: {
      pluginId: "demo-plugin",
      sessionId: "source-session",
      turnId: "turn-1",
      invocationId: "invocation-1",
    },
  });
}

test("a settlement arriving during an in-flight drain is settled by that same drain", async () => {
  let service;
  let pendingCalls = 0;
  let lateSettle;
  const host = createHost("host-1", async (method) => {
    if (method !== "session.collaboration.pendingDispatch") return {};
    pendingCalls += 1;
    if (pendingCalls === 1) {
      // This pass has already read the settlements, so only a re-armed pass can
      // pick this arrival up.
      lateSettle = service.settle("worker-session", "turn-late").catch(() => {});
      // Let settle() reach drain() while this pass is still in flight.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    }
    return { messages: [] };
  });
  service = createService({ getHost: () => host }).service;

  await service.drain();
  await lateSettle;

  assert.equal(pendingCalls, 2, "the drain loop must re-read the outbox after a late settlement");
  assert.deepEqual(
    methodCalls(host, "session.collaboration.settle").map((entry) => entry.params),
    [{ turnId: "turn-late" }],
  );
});

test("a settlement recorded against a previous host is settled on the current host", async () => {
  const previous = createHost("host-1", () => ({ messages: [] }));
  const current = createHost("host-2", () => ({ messages: [] }));
  let host = previous;
  let flush = false;
  const { service } = createService({ getHost: () => host, flushTranscript: async () => flush });

  await service.settle("worker-session", "turn-old");
  assert.equal(methodCalls(previous, "session.collaboration.settle").length, 0);

  host = current;
  flush = true;
  await service.drain();
  assert.deepEqual(
    methodCalls(current, "session.collaboration.settle").map((entry) => entry.params),
    [{ turnId: "turn-old" }],
  );

  await service.drain();
  assert.equal(
    methodCalls(current, "session.collaboration.settle").length,
    1,
    "a successfully settled turn must not be replayed",
  );
});

test("a failed settlement keeps its entry and is retried on the next drain", async () => {
  let rejectSettle = true;
  const host = createHost("host-1", (method) => {
    if (method === "session.collaboration.settle" && rejectSettle) {
      throw Object.assign(new Error("The host is unavailable"), { code: "HOST_UNAVAILABLE" });
    }
    return { messages: [] };
  });
  const { service } = createService({ getHost: () => host });

  await assert.rejects(service.settle("worker-session", "turn-retry"), /host is unavailable/i);

  rejectSettle = false;
  await service.drain();
  const settles = methodCalls(host, "session.collaboration.settle");
  assert.equal(settles.length, 2, "the retained entry must be retried");
  assert.deepEqual(settles[1].params, { turnId: "turn-retry" });
});

async function drainBusyDelivery(kind, failure, batchable = false) {
  const pending = sessionMessage({ id: `message-${kind}`, kind });
  const host = createHost("host-1", (method) => {
    if (method === "session.collaboration.pendingDispatch") return { messages: [pending] };
    if (method === "session.collaboration.message") return { message: pending, ...(batchable ? { batchable } : {}) };
    return {};
  });
  const bridge = {
    queue: { list: () => [], cancelSessionMessage: async () => {} },
    agentHost: { startTurn: async () => { throw failure; } },
    interruptSessionMessage: async () => {},
  };
  const { service, logs } = createService({ getHost: () => host, bridge });
  await service.drain();
  return { failures: methodCalls(host, "session.collaboration.fail"), logs };
}

function busyError(message) {
  return Object.assign(new Error(message), { data: { errorCode: "AGENT_BUSY" } });
}

test("a busy non-completion delivery persists a coded and bounded failure", async () => {
  const { failures } = await drainBusyDelivery("message", busyError("x".repeat(3000)));
  assert.equal(failures.length, 1);
  assert.equal(failures[0].params.messageId, "message-message");
  assert.ok(failures[0].params.error.startsWith("AGENT_BUSY: "));
  assert.equal(failures[0].params.error.length, 2000);
});

test("a busy completion delivery stays pending without persisting a failure", async () => {
  const { failures, logs } = await drainBusyDelivery("completion", busyError("Inbox is full"));
  assert.deepEqual(failures, []);
  assert.ok(logs.some((entry) => entry.message === "Session delivery is pending or failed"));
});

test("a Host-verified explicit report also stays pending when the queue is busy", async () => {
  const { failures } = await drainBusyDelivery("message", busyError("queue full"), true);
  assert.deepEqual(failures, []);
});

test("an uncoded delivery failure persists the FAILED fallback code", async () => {
  const { failures } = await drainBusyDelivery("message", new Error("Agent runtime restarted"));
  assert.equal(failures.length, 1);
  assert.equal(failures[0].params.error, "FAILED: Agent runtime restarted");
});

test("an invalid session message kind is rejected before any host send", async () => {
  const host = createHost("host-1", () => ({ messages: [] }));
  const { service } = createService({ getHost: () => host, activeTurns: { "source-session": "turn-1" } });

  await assert.rejects(
    invokeSessionSend(service, { sessionId: "target-session", content: "hello", kind: "broadcast" }),
    { code: "INVALID_ARGUMENT", message: "kind must be task or message" },
  );
  assert.deepEqual(host.calls, []);
});

test("an omitted session message kind defaults to message", async () => {
  for (const kind of [undefined, "task", "message"]) {
    const stored = sessionMessage({ status: "completed" });
    const host = createHost("host-1", (method) => {
      if (method === "session.collaboration.send") return { message: stored };
      if (method === "session.collaboration.message") return { message: stored };
      return {};
    });
    const { service } = createService({ getHost: () => host, activeTurns: { "source-session": "turn-1" } });

    await invokeSessionSend(service, {
      sessionId: "target-session",
      content: "hello",
      idempotencyKey: `session-message-${kind}`,
      ...(kind === undefined ? {} : { kind }),
    });

    const send = methodCalls(host, "session.collaboration.send");
    assert.equal(send.length, 1);
    assert.equal(send[0].params.kind, kind ?? "message");
  }
});

// Spawning a worker is the agent choosing a model for work it delegates, so
// the per-model "Available for AI delegation" opt-in governs it the same way
// it governs `Task.model` (#386).
const SPAWN_PROVIDERS = [
  {
    id: "provider-a",
    name: "Provider A",
    enabled: true,
    authKind: "none",
    models: [
      { id: "default-model" },
      { id: "private-model" },
      { id: "delegable-model", availableForSubagents: true },
    ],
  },
];

function spawnHost() {
  const stored = sessionMessage({ id: "spawn-message", status: "completed", kind: "task" });
  return createHost("host-1", (method) => {
    if (method === "providers.list") return { providers: SPAWN_PROVIDERS };
    if (method === "settings.get") {
      return { defaultProviderId: "provider-a", defaultModelId: "default-model" };
    }
    if (method === "session.collaboration.spawn") return { message: stored };
    if (method === "session.collaboration.message") return { message: stored };
    return { messages: [] };
  });
}

function invokeSpawn(service, args) {
  return service.invoke({
    operation: "session/collaboration/spawn",
    source: "plugin",
    args: [args],
    pluginContext: {
      pluginId: "demo-plugin",
      sessionId: "source-session",
      turnId: "turn-1",
      invocationId: "invocation-1",
    },
  });
}

function spawnService(host) {
  return createService({ getHost: () => host, activeTurns: { "source-session": "turn-1" } }).service;
}

test("spawn refuses a model the user did not enable for AI delegation (#386)", async () => {
  const host = spawnHost();

  await assert.rejects(
    invokeSpawn(spawnService(host), { task: "Review the diff", modelKey: "provider-a/private-model" }),
    { code: "PERMISSION_DENIED", message: /not enabled for AI delegation/ },
  );
  assert.deepEqual(methodCalls(host, "session.collaboration.spawn"), []);
});

test("spawn accepts a model enabled for AI delegation (#386)", async () => {
  const host = spawnHost();

  await invokeSpawn(spawnService(host), { task: "Review the diff", modelKey: "provider-a/delegable-model" });

  const spawns = methodCalls(host, "session.collaboration.spawn");
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].params.providerId, "provider-a");
  assert.equal(spawns[0].params.modelId, "delegable-model");
});

test("spawn treats the default model's own key as inheritance, not a selection (#386)", async () => {
  const host = spawnHost();

  await invokeSpawn(spawnService(host), { task: "Review the diff", modelKey: "provider-a/default-model" });

  const spawns = methodCalls(host, "session.collaboration.spawn");
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].params.modelId, "default-model");
});

test("spawn without a model key still prefers an enabled model over the default (#386)", async () => {
  const host = spawnHost();

  await invokeSpawn(spawnService(host), { task: "Review the diff" });

  const spawns = methodCalls(host, "session.collaboration.spawn");
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].params.modelId, "delegable-model");
});

test("spawn without a model key never selects an un opted-in default model (#1183)", async () => {
  // No model carries availableForSubagents, so the old isDefault fallback
  // silently spent the default model for delegation.
  const providers = [
    {
      id: "provider-a",
      name: "Provider A",
      enabled: true,
      authKind: "none",
      models: [{ id: "default-model" }, { id: "private-model" }],
    },
  ];
  const stored = sessionMessage({ id: "spawn-message", status: "completed", kind: "task" });
  const host = createHost("host-1", (method) => {
    if (method === "providers.list") return { providers };
    if (method === "settings.get") {
      return { defaultProviderId: "provider-a", defaultModelId: "default-model" };
    }
    if (method === "session.collaboration.spawn") return { message: stored };
    return { messages: [] };
  });

  await assert.rejects(
    invokeSpawn(spawnService(host), { task: "Review the diff" }),
    { code: "MODEL_NOT_CONFIGURED" },
  );
  assert.deepEqual(methodCalls(host, "session.collaboration.spawn"), []);
});

test("a built-in send binds the calling session and its live turn", async () => {
  const stored = sessionMessage({ status: "completed", pluginId: "builtin:session-messaging" });
  const host = createHost("host-1", (method) => {
    if (method === "session.collaboration.send") return { message: stored };
    if (method === "session.collaboration.message") return { message: stored };
    return {};
  });
  const { service } = createService({
    getHost: () => host,
    activeTurns: { "source-session": "turn-live" },
  });

  await service.invokeBuiltin({
    sessionId: "source-session",
    turnId: "turn-live",
    operation: "send",
    // A model that tries to name its own sender must not be believed.
    args: {
      sessionId: "target-session",
      content: "review the diff",
      sourceSessionId: "someone-else",
      pluginId: "someone-else",
    },
  });

  const send = methodCalls(host, "session.collaboration.send");
  assert.equal(send.length, 1);
  assert.equal(send[0].params.sourceSessionId, "source-session");
  assert.equal(send[0].params.pluginId, "builtin:session-messaging");
  assert.equal(send[0].params.sourceTurnId, "turn-live");
  assert.equal(send[0].params.kind, "task", "a built-in send defaults to a task");
});

test("a built-in send by taskId resolves the task's own session", async () => {
  // Employee mode 0.5 slice 3: the steward addresses the work, not a session id,
  // so the host names the task's session and the caller never guesses one.
  const host = createHost("host-1", (method) => {
    if (method === "task.get") {
      return { task: { id: "task-1", sessionId: "task-session-1", shortId: "task-1", stage: "working" } };
    }
    if (method === "session.collaboration.send") return { message: sessionMessage({ targetSessionId: "task-session-1" }) };
    if (method === "session.collaboration.message") return { message: sessionMessage({ id: "message-1", targetSessionId: "task-session-1" }) };
    return {};
  });
  const { service } = createService({
    getHost: () => host,
    activeTurns: { "source-session": "turn-live" },
  });

  // Starting the turn needs an Agent runtime; this test is about the ledger row
  // the host wrote, so a missing runtime is the expected end of the call.
  await service
    .invokeBuiltin({
      sessionId: "source-session",
      turnId: "turn-live",
      operation: "send",
      args: { taskId: "task-1", content: "also add the retry" },
    })
    .catch((error) => assert.equal(error.code, "HOST_UNAVAILABLE"));

  const sends = methodCalls(host, "session.collaboration.send");
  assert.equal(sends.length, 1);
  assert.equal(sends[0].params.sessionId, "task-session-1");
  assert.equal(sends[0].params.content, "also add the retry");
  // The task id travels too, so the host can apply its own open-task check.
  assert.equal(sends[0].params.taskId, "task-1");
});

test("a follow-up to an archived task is refused and never delivered", async () => {
  const host = createHost("host-1", (method) => {
    if (method === "task.get") {
      return {
        task: {
          id: "task-1",
          sessionId: "task-session-1",
          shortId: "task-1",
          stage: "person/accept",
          archivedAt: "2026-11-12T10:00:00.000Z",
        },
      };
    }
    return {};
  });
  const { service } = createService({
    getHost: () => host,
    activeTurns: { "source-session": "turn-live" },
  });

  await assert.rejects(
    service.invokeBuiltin({
      sessionId: "source-session",
      turnId: "turn-live",
      operation: "send",
      args: { taskId: "task-1", content: "one more thing" },
    }),
    { code: "TASK_ARCHIVED" },
  );
  // Nothing reached the ledger: an archived task is not a place work can go.
  assert.deepEqual(methodCalls(host, "session.collaboration.send"), []);
});

test("a follow-up to a task that does not exist is refused by name", async () => {
  const host = createHost("host-1", (method) => (method === "task.get" ? {} : {}));
  const { service } = createService({
    getHost: () => host,
    activeTurns: { "source-session": "turn-live" },
  });

  await assert.rejects(
    service.invokeBuiltin({
      sessionId: "source-session",
      turnId: "turn-live",
      operation: "send",
      args: { taskId: "task-missing", content: "hello" },
    }),
    { code: "TASK_NOT_FOUND" },
  );
  assert.deepEqual(methodCalls(host, "session.collaboration.send"), []);
});

test("a built-in send without a live turn is refused before any host send", async () => {
  const host = createHost("host-1", () => ({}));
  const { service } = createService({ getHost: () => host });

  await assert.rejects(
    service.invokeBuiltin({ sessionId: "source-session", turnId: "turn-live", operation: "send", args: { sessionId: "target-session", content: "hi" } }),
    { code: "PERMISSION_DENIED" },
  );
  await assert.rejects(
    service.invokeBuiltin({ sessionId: "", turnId: "turn-live", operation: "list", args: {} }),
    { code: "PERMISSION_DENIED" },
  );
  assert.deepEqual(host.calls, []);
});

test("a built-in send is refused once its own turn has ended", async () => {
  // The exact shape of a stale approval: the card was raised in turn-1, the
  // user stopped, and turn-2 now owns the session. Approving the old card must
  // not deliver under turn-2.
  const host = createHost("host-1", () => ({ messages: [] }));
  const { service } = createService({
    getHost: () => host,
    activeTurns: { "source-session": "turn-2" },
  });

  await assert.rejects(
    service.invokeBuiltin({
      sessionId: "source-session",
      turnId: "turn-1",
      operation: "send",
      args: { sessionId: "target-session", content: "hi" },
    }),
    { code: "PERMISSION_DENIED", message: "The requesting turn is no longer active" },
  );
  assert.deepEqual(methodCalls(host, "session.collaboration.send"), []);
});

test("a built-in read never returns another sender's delivery", async () => {
  const foreign = sessionMessage({ pluginId: "demo-plugin", sourceSessionId: "other-session" });
  const host = createHost("host-1", (method) => {
    if (method === "session.collaboration.result") return { ready: true, message: foreign };
    return { messages: [] };
  });
  const { service } = createService({ getHost: () => host, activeTurns: { "source-session": "turn-1" } });

  // Another sender's latest delivery reads as "nothing of yours", not as content.
  assert.deepEqual(
    await service.invokeBuiltin({
      sessionId: "source-session", turnId: "turn-1", operation: "result", args: { sessionId: "target-session" },
    }),
    { ready: false, message: null },
  );
  // Naming it explicitly is a refusal, not a silent empty answer.
  await assert.rejects(
    service.invokeBuiltin({
      sessionId: "source-session", turnId: "turn-1", operation: "result",
      args: { sessionId: "target-session", messageId: foreign.id },
    }),
    { code: "PERMISSION_DENIED" },
  );
});

test("a built-in read returns this session's own delivery", async () => {
  const own = sessionMessage({ pluginId: "builtin:session-messaging", sourceSessionId: "source-session" });
  const host = createHost("host-1", (method) => {
    if (method === "session.collaboration.result") return { ready: true, message: own };
    return { messages: [] };
  });
  const { service } = createService({ getHost: () => host, activeTurns: { "source-session": "turn-1" } });

  const outcome = await service.invokeBuiltin({
    sessionId: "source-session", turnId: "turn-1", operation: "result", args: { sessionId: "target-session" },
  });
  assert.equal(outcome.ready, true);
  assert.equal(outcome.message.id, own.id);
});

test("a plugin cannot claim the built-in delivery owner", async () => {
  const host = createHost("host-1", () => ({}));
  const { service } = createService({ getHost: () => host, activeTurns: { "source-session": "turn-1" } });

  await assert.rejects(
    service.invoke({
      operation: "session/collaboration/send",
      source: "plugin",
      args: [{ sessionId: "target-session", content: "hi" }],
      pluginContext: {
        pluginId: "builtin:session-messaging",
        sessionId: "source-session",
        turnId: "turn-1",
        invocationId: "invocation-1",
      },
    }),
    { code: "PERMISSION_DENIED", message: "The session collaboration owner is reserved" },
  );
  assert.deepEqual(host.calls, []);
});

test("a queued built-in delivery is dispatched without a plugin row", async () => {
  const stored = sessionMessage({ pluginId: "builtin:session-messaging", status: "queued" });
  const started = [];
  const host = createHost("host-1", (method) => {
    if (method === "session.collaboration.send") return { message: stored };
    if (method === "session.collaboration.message") {
      return { message: { ...stored, status: started.length ? "running" : "queued" } };
    }
    return {};
  });
  const { service } = createService({
    getHost: () => host,
    activeTurns: { "source-session": "turn-live" },
    // No plugin is loaded at all: a built-in owner must not be reported as a
    // disabled plugin.
    pluginLoaded: false,
    bridge: {
      queue: { list: () => [] },
      agentHost: { startTurn: async (_principal, input) => started.push(input) },
    },
  });

  const delivered = await service.invokeBuiltin({
    sessionId: "source-session",
    turnId: "turn-live",
    operation: "send",
    args: { sessionId: "target-session", content: "review the diff" },
  });

  assert.equal(started.length, 1);
  assert.equal(started[0].sessionId, "target-session");
  assert.equal(started[0].input.sessionMessageId, stored.id);
  assert.equal(delivered.sessionId, "target-session");
});

/**
 * Dispatch one built-in send whose target is busy, so the Host queues the
 * delivery and `delivery: "now"` has something to promote.
 */
async function builtinSendWithBusyTarget({ delivery, promote } = {}) {
  const stored = sessionMessage({ pluginId: "builtin:session-messaging", status: "queued" });
  const host = createHost("host-1", (method) => {
    if (method === "session.collaboration.send") return { message: stored };
    if (method === "session.collaboration.message") return { message: stored };
    return {};
  });
  const { service, logs } = createService({
    getHost: () => host,
    activeTurns: { "source-session": "turn-live" },
    pluginLoaded: false,
    bridge: {
      queue: {
        list: () => [],
        // The real bridge promotes through Agent Host's turn/prioritize.
        prioritize: async (turnId) => promote(turnId),
      },
      agentHost: {
        startTurn: async () => ({ accepted: true, turn: { id: "turn-promoted", status: "queued" } }),
      },
    },
  });
  const delivered = await service.invokeBuiltin({
    sessionId: "source-session",
    turnId: "turn-live",
    operation: "send",
    args: {
      sessionId: "target-session",
      content: "review the diff",
      ...(delivery ? { delivery } : {}),
    },
  });
  return { delivered, logs };
}

test("a now delivery promotes the queued turn the Host just accepted", async () => {
  const promoted = [];
  const { delivered } = await builtinSendWithBusyTarget({
    delivery: "now",
    promote: async (turnId) => promoted.push(turnId),
  });

  // Promotion is what makes the Host steer the text into the running turn; a
  // delivery that only queued would wait for the target's current work.
  assert.deepEqual(promoted, ["turn-promoted"]);
  assert.equal(delivered.inserted, true);
});

test("an ordinary delivery is left behind the target's current work", async () => {
  const promoted = [];
  const { delivered } = await builtinSendWithBusyTarget({
    promote: async (turnId) => promoted.push(turnId),
  });

  assert.deepEqual(promoted, []);
  assert.equal(delivered.inserted, undefined);
});

test("a refused promotion still delivers, without claiming an insertion", async () => {
  const { delivered, logs } = await builtinSendWithBusyTarget({
    delivery: "now",
    promote: async () => {
      throw Object.assign(new Error("only a queued turn can be prioritized"), { code: "CONFLICT" });
    },
  });

  // The message is already in the target's queue: a refused promotion must not
  // turn a completed delivery into a failure.
  assert.equal(delivered.sessionId, "target-session");
  assert.equal(delivered.inserted, undefined);
  assert.ok(logs.some((entry) => entry.message === "Session delivery could not be promoted into the running turn"));
});

test("a delivery owned by a plugin still fails when that plugin is gone", async () => {
  const stored = sessionMessage({ pluginId: "demo-plugin", status: "queued" });
  // drain() reads the completion outbox before dispatching.
  const host = createHost("host-1", (method) => {
    if (method === "session.collaboration.pendingDispatch") return { messages: [stored] };
    if (method === "session.collaboration.message") return { message: stored };
    return {};
  });
  const { service } = createService({
    getHost: () => host,
    activeTurns: { "source-session": "turn-live" },
    pluginLoaded: false,
    bridge: { queue: { list: () => [] }, agentHost: { startTurn: async () => assert.fail("must not start") } },
  });

  await service.drain();

  const failures = methodCalls(host, "session.collaboration.fail");
  assert.equal(failures.length, 1);
  assert.match(failures[0].params.error, /^ABORTED/);
});

// --- Built-in session creation (ADR session-create-tool) -------------------

/** The ready-model catalog and settings every create path reads first. */
function createHostFor(settings, providers) {
  return createHost("host-1", (method) => {
    if (method === "settings.get") return settings;
    if (method === "providers.list") return { providers };
    if (method === "session.get") return { session: { projectPath: "/work/app", thinkingLevel: "high" } };
    if (method === "session.create") return { session: { id: "created-session", title: "Review the diff" } };
    return {};
  });
}

const READY_PROVIDER = {
  id: "p1",
  name: "Provider one",
  enabled: true,
  hasSecret: true,
  models: [{ id: "m1" }],
};

function invokeBuiltinCreate(service, args = { title: "Review the diff" }) {
  return service.invokeBuiltin({
    sessionId: "source-session",
    turnId: "turn-1",
    operation: "create",
    args,
  });
}

test("a built-in create makes a session on the user's model and reports its id", async () => {
  const host = createHostFor({ sessionCreateModel: { providerId: "p1", modelId: "m1" } }, [READY_PROVIDER]);
  const { service, changes } = createService({
    getHost: () => host,
    activeTurns: { "source-session": "turn-1" },
  });

  const created = await invokeBuiltinCreate(service, {
    title: "Review the diff",
    // A model that tries to name the model, the project or the sender must not
    // be believed: those come from settings and the host.
    providerId: "someone-else",
    modelId: "someone-else",
    projectPath: "/somewhere/else",
    sourceSessionId: "someone-else",
  });

  assert.deepEqual(created, {
    sessionId: "created-session",
    title: "Review the diff",
    modelKey: "p1/m1",
  });
  const calls = methodCalls(host, "session.create");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, {
    title: "Review the diff",
    mode: "agent",
    providerId: "p1",
    modelId: "m1",
    projectPath: "/work/app",
    thinkingLevel: "high",
    inheritPermissionFromSessionId: "source-session",
    // The row records that the agent made it, and names the session it came
    // from — never the id the tool arguments tried to claim
    // (ADR persisted-session-origin).
    origin: "agent",
    originSessionId: "source-session",
  });
  // The project and thinking level are all the create path needs, so the read
  // must not pull the whole transcript along with them.
  const reads = methodCalls(host, "session.get");
  assert.deepEqual(reads[0].params, { id: "source-session", messageLimit: 1 });
  // The session list has to learn about a session it did not create itself.
  assert.equal(changes.length, 1);
});

test("a built-in create refuses a model the user marked for image generation", async () => {
  // The settings row excludes image models, so a pairing it shows as
  // unavailable must not create a session either: the model would fail at
  // launch, after the session already exists in the user's list.
  const host = createHostFor(
    {
      sessionCreateModel: { providerId: "p1", modelId: "m1" },
      imageGenerationModels: [{ providerId: "p1", modelId: "m1" }],
    },
    [READY_PROVIDER],
  );
  const { service } = createService({
    getHost: () => host,
    activeTurns: { "source-session": "turn-1" },
  });

  await assert.rejects(invokeBuiltinCreate(service), { code: "MODEL_UNAVAILABLE" });
  assert.deepEqual(methodCalls(host, "session.create"), []);

  // The active default counts too, not only the stored candidate list.
  const activeOnly = createHostFor(
    {
      sessionCreateModel: { providerId: "p1", modelId: "m1" },
      imageGeneration: { providerId: "p1", modelId: "m1" },
    },
    [READY_PROVIDER],
  );
  const second = createService({
    getHost: () => activeOnly,
    activeTurns: { "source-session": "turn-1" },
  });
  await assert.rejects(invokeBuiltinCreate(second.service), { code: "MODEL_UNAVAILABLE" });
  assert.deepEqual(methodCalls(activeOnly, "session.create"), []);
});

test("a built-in create refuses while no session creation model is configured", async () => {
  const host = createHostFor({}, [READY_PROVIDER]);
  const { service } = createService({
    getHost: () => host,
    activeTurns: { "source-session": "turn-1" },
  });

  await assert.rejects(invokeBuiltinCreate(service), { code: "MODEL_NOT_CONFIGURED" });
  assert.deepEqual(methodCalls(host, "session.create"), []);
});

test("a built-in create refuses a configured model the runtime cannot launch", async () => {
  const host = createHostFor({ sessionCreateModel: { providerId: "p1", modelId: "removed" } }, [READY_PROVIDER]);
  const { service } = createService({
    getHost: () => host,
    activeTurns: { "source-session": "turn-1" },
  });

  await assert.rejects(invokeBuiltinCreate(service), { code: "MODEL_UNAVAILABLE" });
  assert.deepEqual(methodCalls(host, "session.create"), []);
});

test("a built-in create is refused once its own turn has ended", async () => {
  const host = createHostFor({ sessionCreateModel: { providerId: "p1", modelId: "m1" } }, [READY_PROVIDER]);
  const { service } = createService({
    getHost: () => host,
    activeTurns: { "source-session": "turn-2" },
  });

  await assert.rejects(
    service.invokeBuiltin({
      sessionId: "source-session",
      turnId: "turn-1",
      operation: "create",
      args: { title: "Review the diff" },
    }),
    { code: "PERMISSION_DENIED", message: "The requesting turn is no longer active" },
  );
  assert.deepEqual(methodCalls(host, "session.create"), []);
});

test("a built-in create uses the configured thinking level instead of the source or tool arguments", async () => {
  for (const thinkingLevel of ["off", "minimal", "low", "medium", "high", "xhigh", "max", "omit"]) {
    const host = createHostFor({
      sessionCreateModel: { providerId: "p1", modelId: "m1", thinkingLevel },
    }, [READY_PROVIDER]);
    const { service } = createService({
      getHost: () => host,
      activeTurns: { "source-session": "turn-1" },
    });

    await invokeBuiltinCreate(service, { title: "Review the diff", thinkingLevel: "low" });
    const [created] = methodCalls(host, "session.create");
    assert.equal(created.params.thinkingLevel, thinkingLevel);
    assert.equal(created.params.inheritPermissionFromSessionId, "source-session");
    assert.equal(created.params.projectPath, "/work/app");
  }
});

// ---- model and role selection (ADR session-create-model-and-role) ----------

const DELEGATION_PROVIDER = {
  id: "p1",
  name: "Provider one",
  enabled: true,
  hasSecret: true,
  // m1 is the session-creation model, m2 a role pin nobody opted into, m3 the
  // only model the user enabled for AI delegation.
  models: [{ id: "m1" }, { id: "m2" }, { id: "m3", availableForSubagents: true }],
};

function definition(overrides = {}) {
  return {
    name: "fixer",
    description: "Implement a complete multi-file change from a spec.",
    tools: ["Read", "Glob", "Grep", "Edit", "Write", "Bash"],
    prompt: "You are Fixer — implement the change the task describes.",
    source: "builtin",
    ...overrides,
  };
}

function createWithRoles({
  settings = { sessionCreateModel: { providerId: "p1", modelId: "m1" } },
  definitions = [definition()],
  providers = [DELEGATION_PROVIDER],
} = {}) {
  const host = createHostFor(settings, providers);
  const created = createService({
    getHost: () => host,
    activeTurns: { "source-session": "turn-1" },
    subagentDefinitions: async () => definitions,
  });
  return { host, ...created };
}

test("a built-in create runs on a model the user enabled for AI delegation", async () => {
  const { host, service } = createWithRoles();

  const created = await invokeBuiltinCreate(service, { title: "Review", model: "p1/m3" });

  assert.equal(created.modelKey, "p1/m3");
  const [call] = methodCalls(host, "session.create");
  assert.equal(call.params.providerId, "p1");
  assert.equal(call.params.modelId, "m3");
  // Naming a model is not authorization to set a role or a ceiling.
  assert.equal(call.params.agentName, undefined);
  assert.equal(call.params.permissionMode, undefined);
  assert.equal(call.params.inheritPermissionFromSessionId, "source-session");
});

test("a built-in create refuses a model outside the delegation opt-in before any session exists", async () => {
  const { host, service } = createWithRoles();

  await assert.rejects(invokeBuiltinCreate(service, { title: "Review", model: "p1/m2" }), {
    code: "PERMISSION_DENIED",
  });
  assert.deepEqual(methodCalls(host, "session.create"), []);
});

test("a built-in create refuses a model key it cannot resolve", async () => {
  const { host, service } = createWithRoles();

  await assert.rejects(invokeBuiltinCreate(service, { title: "Review", model: "ghost/m1" }), {
    code: "MODEL_UNAVAILABLE",
  });
  assert.deepEqual(methodCalls(host, "session.create"), []);
});

test("a role's own model pin needs no delegation opt-in and stamps the role", async () => {
  const { host, service } = createWithRoles({
    definitions: [
      definition({
        model: { providerId: "provider-one", modelId: "m2" },
        thinkingLevel: "low",
        permission: "ask",
      }),
    ],
  });

  const created = await invokeBuiltinCreate(service, { title: "Fix the build", agent: "fixer" });

  assert.equal(created.agentName, "fixer");
  assert.equal(created.modelKey, "p1/m2");
  const [call] = methodCalls(host, "session.create");
  assert.equal(call.params.providerId, "p1");
  assert.equal(call.params.modelId, "m2");
  assert.equal(call.params.agentName, "fixer");
  // The role's own thinking level, and its narrower scope handed to the host,
  // which keeps the stricter of it and the inherited ceiling.
  assert.equal(call.params.thinkingLevel, "low");
  assert.equal(call.params.permissionMode, "ask");
  assert.equal(call.params.inheritPermissionFromSessionId, "source-session");
  assert.equal(call.params.origin, "agent");
  assert.equal(call.params.originSessionId, "source-session");
});

test("a model argument outranks a role's own pin", async () => {
  const { host, service } = createWithRoles({
    definitions: [definition({ model: { providerId: "provider-one", modelId: "m2" } })],
  });

  await invokeBuiltinCreate(service, { title: "Fix", agent: "fixer", model: "p1/m3" });

  const [call] = methodCalls(host, "session.create");
  assert.equal(call.params.modelId, "m3");
  assert.equal(call.params.agentName, "fixer");
});

test("an unknown or switched-off role is refused and names the ones that are valid", async () => {
  // A switched-off builtin never reaches this list (ADR 0270), so "disabled" and
  // "unknown" are one refusal with one message.
  const { host, service } = createWithRoles();

  await assert.rejects(invokeBuiltinCreate(service, { title: "Fix", agent: "code-reviewer" }), {
    code: "INVALID_ARGUMENT",
    message: /Available: fixer/,
  });
  assert.deepEqual(methodCalls(host, "session.create"), []);
});

test("a role whose definition declares no scope adds no permission narrowing", async () => {
  const { host, service } = createWithRoles({ definitions: [definition({ permission: "inherit" })] });

  await invokeBuiltinCreate(service, { title: "Fix", agent: "fixer" });

  const [call] = methodCalls(host, "session.create");
  assert.equal(call.params.permissionMode, undefined);
  assert.equal(call.params.agentName, "fixer");
});

test("a model key may be spelled with the vendor alias the catalog prints", async () => {
  // The delegation catalog and a definition pin spell a model `vendor/model`,
  // while `providers.list` keys it by provider id. Both spellings have to land on
  // the same row, or the catalog would advertise a key the tool then refuses.
  const vendorProvider = {
    id: "p9",
    name: "Acme Gateway",
    vendorKey: "acme",
    enabled: true,
    hasSecret: true,
    models: [{ id: "m9", availableForSubagents: true }],
  };
  const { host, service } = createWithRoles({ providers: [vendorProvider] });

  const created = await invokeBuiltinCreate(service, { title: "Review", model: "acme/m9" });

  assert.equal(created.modelKey, "p9/m9");
  const [call] = methodCalls(host, "session.create");
  assert.equal(call.params.providerId, "p9");
  assert.equal(call.params.modelId, "m9");
});

test("a busy parent buffers completion deliveries behind one wake even across concurrent drains", async () => {
  const messages = Array.from({ length: 5 }, (_, index) => sessionMessage({
    id: `completion-${index}`, kind: "completion", content: "same result prefix",
  }));
  const queue = [];
  const host = createHost("host", (method, params) => {
    if (method === "session.collaboration.pendingDispatch") return { messages };
    if (method === "session.collaboration.message") return { message: messages.find((m) => m.id === params.messageId) };
    return {};
  });
  const starts = [];
  const bridge = {
    queue: { list: () => [...queue] },
    agentHost: { startTurn: async (_principal, request) => {
      starts.push(request);
      await new Promise((resolve) => setImmediate(resolve));
      queue.push({ sessionMessageId: request.input.sessionMessageId });
      return { turn: { id: `wake-${starts.length}`, status: "queued" } };
    } },
  };
  const { service } = createService({ host, bridge });
  await Promise.all([service.drain(), service.drain(), service.drain()]);
  await service.drain();
  assert.equal(starts.length, 1, "completion rows must share one queued wake, not one turn per receipt");
  assert.equal(queue.length, 1);
});

test("concurrent explicit reports share a wake and now promotes that wake with an accurate result", async () => {
  const reports = ["a", "b", "c"].map((id) => sessionMessage({
    id, pluginId: "builtin:session-messaging", kind: "message", content: id,
    notifyOnCompletion: false, replyToMessageId: `task-${id}`, permissionCeiling: "ask",
  }));
  const queue = [];
  const started = [];
  const promoted = [];
  const host = createHost("host", (method, params) => {
    if (method === "session.collaboration.send") return { message: reports.find((m) => m.content === params.content) };
    if (method === "session.collaboration.message") return { message: reports.find((m) => m.id === params.messageId), batchable: true };
    return {};
  });
  let refuse = false;
  const { service } = createService({ host, activeTurns: { "source-session": "live" }, bridge: {
    queue: { list: () => [...queue], prioritize: async (id) => {
      if (refuse) throw new Error("turn ended");
      promoted.push(id);
    } },
    agentHost: { startTurn: async (_principal, request) => {
      started.push(request);
      await new Promise((resolve) => setImmediate(resolve));
      queue.push({ id: "one-wake", sessionMessageId: request.input.sessionMessageId });
      return { turn: { id: "one-wake", status: "queued" } };
    } },
  } });
  const send = (content, delivery) => service.invokeBuiltin({ sessionId: "source-session", turnId: "live", operation: "send",
    args: { sessionId: "target-session", content, kind: "message", notifyOnCompletion: false, delivery } });
  await Promise.all([send("a", "queue"), send("b", "queue")]);
  assert.equal(started.length, 1);
  assert.equal((await send("c", "now")).inserted, true);
  assert.deepEqual(promoted, ["one-wake"]);
  refuse = true;
  assert.equal((await send("c", "now")).inserted, undefined);
  assert.equal(started.length, 1);
});

test("a slow completion does not serialize independent targets or explicit deliveries", { timeout: 2000 }, async () => {
  const messages = [
    sessionMessage({ id: "completion-a", kind: "completion", targetSessionId: "parent-a" }),
    sessionMessage({ id: "completion-b", kind: "completion", targetSessionId: "parent-b" }),
    sessionMessage({ id: "explicit-a", kind: "task", targetSessionId: "parent-a" }),
    sessionMessage({ id: "explicit-b", kind: "task", targetSessionId: "parent-b" }),
  ];
  const host = createHost("host", (method, params) => {
    if (method === "session.collaboration.pendingDispatch") return { messages };
    if (method === "session.collaboration.message") return { message: messages.find((m) => m.id === params.messageId) };
    return {};
  });
  let release;
  const allAdmitted = new Promise((resolve) => { release = resolve; });
  const started = new Set();
  const bridge = {
    queue: { list: () => [] },
    agentHost: { startTurn: async (_principal, request) => {
      started.add(request.input.sessionMessageId);
      if (started.size === messages.length) release();
      await allAdmitted;
      return { turn: { id: request.input.sessionMessageId, status: "queued" } };
    } },
  };
  const { service } = createService({ host, bridge });
  await service.drain();
  assert.equal(started.size, 4);
});
