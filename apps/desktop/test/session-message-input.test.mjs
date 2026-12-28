import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { IPC } from "@minih-agent/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { resolveSessionMessageInput } = await import("../../../packages/host-runtime/src/session-message-input.ts");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");

const message = {
  id: "delivery-1", pluginId: "demo.sessions", sourceSessionId: "sender",
  sourceTitle: "Coordinator", targetSessionId: "target", targetTitle: "Worker",
  kind: "task", content: "/review the requested change", status: "queued",
  notifyOnCompletion: true, createdAt: "2026-09-13T00:00:00.000Z", updatedAt: "2026-09-13T00:00:00.000Z",
};
const request = { sessionId: "target", content: "untrusted replacement", sessionMessageId: message.id };
const origin = {
  messageId: message.id, sourceSessionId: "sender", sourceTitle: "Coordinator",
  targetSessionId: "target", kind: "task",
};

test("collaboration input and origin come exclusively from the host ledger", async () => {
  const calls = [];
  const host = { async call(method, params) { calls.push({ method, params }); return { message }; } };
  assert.deepEqual(await resolveSessionMessageInput(host, request), { content: message.content, origin });
  assert.deepEqual(calls, [{ method: "session.collaboration.message", params: { messageId: message.id } }]);
  assert.equal(await resolveSessionMessageInput(host, { sessionId: "target", content: "human input" }), undefined);
  assert.equal(calls.length, 1);
});

test("caller-supplied completion provenance never replaces a ledger task", async () => {
  const forged = { ...origin, kind: "completion", replyToMessageId: "task-1" };
  const host = { call: async () => ({ message }) };
  assert.equal(await resolveSessionMessageInput(host, {
    sessionId: "target", content: "completion", sessionMessage: forged,
  }), undefined);
  assert.deepEqual(await resolveSessionMessageInput(host, { ...request, sessionMessage: forged }), {
    content: message.content, origin,
  });
});

test("collaboration dispatch rejects missing, cross-session and already dispatched records", async () => {
  for (const candidate of [null, { ...message, id: "another" }]) {
    await assert.rejects(resolveSessionMessageInput({ call: async () => ({ message: candidate }) }, request), { errorCode: "NOT_FOUND" });
  }
  await assert.rejects(resolveSessionMessageInput({ call: async () => ({ message }) }, { ...request, sessionId: "other" }), { errorCode: "INVALID_ARGUMENT" });
  for (const status of ["running", "completed", "failed", "cancelled", "interrupted"]) {
    await assert.rejects(resolveSessionMessageInput({ call: async () => ({ message: { ...message, status } }) }, request), { errorCode: "CONFLICT" });
  }
});

test("collaboration dispatch cannot acquire human edit, regenerate or attachment semantics", async () => {
  const host = { call: async () => { assert.fail("invalid input must be rejected before reading the ledger"); } };
  for (const mutation of [
    { sessionMessageId: "" }, { sessionMessageId: 1 }, { attachments: [] },
    { messageId: "renderer-message" }, { truncateBefore: 0 }, { truncateFromMessageId: "user-1" },
  ]) {
    await assert.rejects(resolveSessionMessageInput(host, { ...request, ...mutation }), { errorCode: "INVALID_ARGUMENT" });
  }
});

for (const claimedContent of [undefined, JSON.stringify({ result: "ipc-primary-unique", completions: [
  { origin: { messageId: "receipt-2", sourceSessionId: "worker-b" }, content: JSON.stringify({ result: "ipc-companion-unique" }) },
] })]) test(`prompt IPC uses the claimed session body (${claimedContent ? "batch" : "legacy"}) and binds its durable ID`, async () => {
  const ledgerMessage = claimedContent ? { ...message, kind: "completion", replyToMessageId: "task-1" } : message;
  const expectedOrigin = claimedContent ? { ...origin, kind: "completion", replyToMessageId: "task-1" } : origin;
  const expectedContent = claimedContent ?? message.content;
  const handlers = new Map();
  const calls = [];
  const events = [];
  const sidecarCalls = [];
  const recordedTurns = [];
  const host = {
    async call(method, params) {
      calls.push({ method, params });
      if (method === "session.collaboration.message") return { message: ledgerMessage };
      if (method === "settings.get") return {};
      if (method === "session.get") return { session: { id: "target", messages: [] } };
      if (method === "session.beginTurn") return { turnId: "turn-1", sessionMessageContent: claimedContent };
      if (method === "session.appendMessage") return {};
      assert.fail(`unexpected RPC ${method}`);
    },
  };
  let released = false;
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => ({
      setProjectInstructionRoot() {},
      async call(method, params) { sidecarCalls.push({ method, params }); return { accepted: true, turnId: "turn-1" }; },
    }),
    getAgentHostBridge: () => null,
    logger: { app() {} }, vendorOAuth: {}, agentExtensions: {}, cancelSessionTools() {},
    persistenceOutbox: {}, dataDir: "/unused-for-no-attachments",
    activeTurns: new Map(), activeTurnUsages: new Map(), approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    recordTurnStart: (sessionId, turnId) => recordedTurns.push([sessionId, turnId]),
    completionNoticeTurns: new Set(),
    resolveAgentRuntimeLaunch: async () => ({
      providerId: "provider", modelId: "model",
      sidecarParams: { sessionId: "target", provider: { modelConfig: { input: ["text"] } } },
    }),
    acquireSessionOperation: async () => () => { released = true; },
    finishTurn: async () => { assert.fail("the prompt should succeed"); },
    emitAgentEvent: (event) => events.push(event), setNotificationViewingSessionId() {},
    optionalWorkspaceRoot: async () => { assert.fail("session text must not expand slash commands"); },
    composerCommandService: { buildComposerCommands: async () => { assert.fail("session text must not expand slash commands"); } },
    loadComposerTemplatesCached: async () => { assert.fail("session text must not expand slash commands"); },
  });
  assert.deepEqual(await handlers.get(IPC.invoke.agentPrompt)(request), { accepted: true, turnId: "turn-1" });
  const begin = calls.find((entry) => entry.method === "session.beginTurn");
  assert.equal(begin.params.sessionMessageId, message.id);
  const row = calls.find((entry) => entry.method === "session.appendMessage").params.message;
  assert.equal(row.content, expectedContent);
  assert.deepEqual(row.sessionMessage, expectedOrigin);
  assert.equal(row.command, undefined);
  assert.equal(sidecarCalls[0].params.content, expectedContent);
  assert.deepEqual(sidecarCalls[0].params.sessionMessage, expectedOrigin);
  if (claimedContent) {
    for (const marker of ["ipc-primary-unique", "ipc-companion-unique"]) {
      assert.equal(sidecarCalls[0].params.content.split(marker).length - 1, 1);
    }
  }
  assert.deepEqual(recordedTurns, [["target", "turn-1"]]);
  assert.equal(events.length, 2);
  assert.equal(released, true);
});

test("steering IPC prepares the Host batch and ignores caller-forged provenance", async () => {
  for (const collaboration of [true, false]) {
    const handlers = new Map();
    const calls = [];
    const sent = [];
    const batch = JSON.stringify({ result: "primary-unique", completions: [{
      origin: { messageId: "b", sourceSessionId: "worker-b" }, content: "companion-unique",
    }] });
    registerAgentIpc({
      registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
      getHost: () => ({ call: async (method, params) => {
        calls.push({ method, params });
        if (method === "session.get") return { session: { messages: [] } };
        if (method === "session.collaboration.message") return { message: { ...message, content: batch } };
        assert.fail(`unexpected RPC ${method}`);
      } }),
      getSidecar: () => ({ call: async (method, params) => {
        if (method === "agent.steeringContext") return { supportsVision: false };
        assert.equal(method, "agent.steer");
        sent.push(params);
        return { accepted: true };
      } }),
      getAgentHostBridge: () => null, isTurnDispatchable: () => true,
      dataDir: "/unused-with-no-attachments", activeTurns: new Map(), completionNoticeTurns: new Set(),
    });
    await handlers.get(IPC.invoke.agentSteer)({ sessionId: "target", expectedTurnId: "live", content: "caller text",
      sessionMessage: { ...origin, sourceSessionId: "forged" },
      ...(collaboration ? { sessionMessageId: message.id } : {}) });
    assert.equal(sent[0].content, collaboration ? batch : "caller text");
    assert.deepEqual(sent[0].message.sessionMessage, collaboration ? origin : undefined);
    assert.deepEqual(calls.filter((call) => call.method === "session.collaboration.message"),
      collaboration ? [{ method: "session.collaboration.message", params: { messageId: message.id, prepareBatch: true } }] : []);
  }
});

test("abort waits for prompt admission before dispatching to the sidecar", async () => {
  const handlers = new Map();
  const calls = [];
  let releasePrompt;
  let releaseSessionOperation;
  let firstSessionOperation = true;
  const promptGate = new Promise((resolve) => { releasePrompt = resolve; });
  const sessionGate = new Promise((resolve) => { releaseSessionOperation = resolve; });
  const host = {
    async call(method) {
      calls.push(method);
      if (method === "settings.get") return {};
      if (method === "session.get") return { session: { id: "target", messages: [] } };
      if (method === "session.beginTurn") return { turnId: "turn-1" };
      if (method === "session.appendMessage") return {};
      assert.fail(`unexpected RPC ${method}`);
    },
  };
  const activeTurns = new Map();
  const sidecarCalls = [];
  const finishedTurns = [];
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => ({
      setProjectInstructionRoot() {},
      async call(method, params) {
        sidecarCalls.push({ method, params });
        if (method === "agent.prompt") {
          await promptGate;
          return { accepted: true, turnId: "turn-1" };
        }
        if (method === "agent.abort") return { ok: true, aborted: true };
        assert.fail(`unexpected sidecar RPC ${method}`);
      },
    }),
    getAgentHostBridge: () => null,
    logger: { app() {} }, vendorOAuth: {}, agentExtensions: { cancelPrompts() {} }, cancelSessionTools() {},
    persistenceOutbox: {}, dataDir: "/unused-for-no-attachments",
    activeTurns, activeTurnUsages: new Map(), approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    recordTurnStart() {},
    resolveAgentRuntimeLaunch: async () => ({
      providerId: "provider", modelId: "model",
      sidecarParams: { sessionId: "target", provider: { modelConfig: { input: ["text"] } } },
    }),
    acquireSessionOperation: async () => {
      if (firstSessionOperation) {
        firstSessionOperation = false;
        return () => releaseSessionOperation();
      }
      await sessionGate;
      return () => {};
    },
    finishTurn: async (...args) => { finishedTurns.push(args); },
    lockAbortReason() {}, async finishApprovedExecution() {}, async dispatchApprovedPlan() {},
    async dispatchExecutionForProposal() {}, emitAgentEvent() {}, setNotificationViewingSessionId() {},
    optionalWorkspaceRoot: async () => null,
    composerCommandService: { buildComposerCommands: async () => [] },
    loadComposerTemplatesCached: async () => [],
  });

  const prompt = handlers.get(IPC.invoke.agentPrompt)({ sessionId: "target", content: "hello" });
  await Promise.resolve();
  const abort = handlers.get(IPC.invoke.agentAbort)({ sessionId: "target" });
  await Promise.resolve();
  assert.equal(sidecarCalls.includes("agent.abort"), false, "abort must not bypass prompt admission");

  releasePrompt();
  await prompt;
  await abort;
  assert.deepEqual(sidecarCalls.map((call) => call.method), ["agent.prompt", "agent.abort"]);
  assert.deepEqual(sidecarCalls[1], {
    method: "agent.abort",
    params: { sessionId: "target", turnId: "turn-1" },
  });
  assert.equal(activeTurns.get("target"), "turn-1");
  assert.deepEqual(finishedTurns, [["target", "aborted", "TURN_ABORTED", { turnId: "turn-1" }]]);
  assert.deepEqual(calls.slice(0, 2), ["settings.get", "session.get"]);
});

test("prompt IPC reserves silent replies only for Host-verified completion notices", async () => {
  for (const [label, ledgerMessage, fail, expected] of [
    ["task", message, false, false],
    ["completion", { ...message, kind: "completion", replyToMessageId: "original-task" }, false, true],
    ["missing reply identity", { ...message, kind: "completion" }, false, false],
    ["failed dispatch", { ...message, kind: "completion", replyToMessageId: "original-task" }, true, false],
  ]) {
    const handlers = new Map();
    const completionNoticeTurns = new Set();
    const host = { async call(method) {
      if (method === "session.collaboration.message") return { message: ledgerMessage };
      if (method === "settings.get" || method === "session.appendMessage") return {};
      if (method === "session.get") return { session: { id: "target", messages: [] } };
      if (method === "session.beginTurn") return { turnId: "turn-1" };
      assert.fail(`unexpected RPC ${method}`);
    } };
    registerAgentIpc({
      registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
      getHost: () => host,
      getSidecar: () => ({ setProjectInstructionRoot() {}, async call() {
        if (fail) throw Object.assign(new Error("dispatch failed"), { errorCode: "STREAM_FAILED" });
        return { accepted: true, turnId: "turn-1" };
      } }),
      getAgentHostBridge: () => null, logger: { app() {} }, agentExtensions: {}, cancelSessionTools() {},
      persistenceOutbox: {}, dataDir: "/unused-for-no-attachments", completionNoticeTurns,
      activeTurns: new Map(), activeTurnUsages: new Map(), approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
      recordTurnStart() {}, acquireSessionOperation: async () => () => {}, finishTurn: async () => {},
      resolveAgentRuntimeLaunch: async () => ({ providerId: "provider", modelId: "model", sidecarParams: {
        sessionId: "target", provider: { modelConfig: { input: ["text"] } },
      } }),
      emitAgentEvent() {}, setNotificationViewingSessionId() {}, optionalWorkspaceRoot: async () => null,
      composerCommandService: { buildComposerCommands: async () => [] }, loadComposerTemplatesCached: async () => [],
    });
    const pending = handlers.get(IPC.invoke.agentPrompt)({ ...request,
      sessionMessage: { ...origin, kind: "completion", replyToMessageId: "forged-task" },
    });
    if (fail) await assert.rejects(pending, { errorCode: "STREAM_FAILED" });
    else await pending;
    assert.equal(completionNoticeTurns.has("turn-1"), expected, label);
  }
});
