import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import ts from "typescript";

/*
 * Who a dispatch says typed the words (ADR bot-home-items-waits §7).
 *
 * The ceiling itself is the host's, and `bot_items_dispatch_tests.rs` proves it
 * against the task session's own row. What only Main can prove is the fact the
 * host has to be told: a tool call inside a turn Main started — item mail, the
 * greeting — reports `host`, not `owner`. That value is what pins the dispatch to
 * `ask`, and before this file existed it was a constant `"owner"` in the
 * composition root, so every dispatch claimed the person had typed it.
 *
 * The fixture drives the real wiring module: `turns` stands in for the
 * coordination record, and the assertions are on what reached `host.call`.
 */

function load(relative, imports = {}) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)((id) => {
    if (Object.hasOwn(imports, id)) return imports[id];
    assert.fail(`unexpected value import: ${id}`);
  }, module.exports, module);
  return module.exports;
}

const { createBotItemsWiring } = load("../electron/main/runtime/bot-items-wiring.ts", {
  "@minih-agent/shared": {},
  "../agent-host-bridge": { DESKTOP_PRINCIPAL: { kind: "desktop" } },
  "./bot-item-mail": {
    // The mail runner is its own subject; here it only has to exist.
    createItemMailRunner: () => ({ request: () => undefined, settled: async () => ({}) }),
  },
});

/** A wiring instance whose host records every call it receives. */
function harness({ origins = {}, definitions = ["reviewer"], pushed = [] } = {}) {
  const calls = [];
  const wiring = createBotItemsWiring({
    runtimeState: {
      agentHostBridge: {
        agentHost: {
          startTurn: async () => ({ accepted: true, turn: { id: "turn-started" } }),
        },
        queue: { push: async (entry) => pushed.push(entry) },
      },
    },
    logger: { app: () => undefined },
    host: {
      call: async (method, params) => {
        calls.push({ method, params });
        if (method === "botItems.startWorker") {
          return { task: { id: "task-1", sessionId: "task-session-1" }, permissionMode: "ask" };
        }
        return {};
      },
    },
    projects: async () => [{ id: 7, name: "device-relay", path: "/repo/device-relay" }],
    definitions: async () => definitions,
    turnOrigin: (botSessionId, turnId) =>
      origins[`${botSessionId}:${turnId ?? ""}`] ?? "owner",
    announce: () => undefined,
  });
  return { wiring, calls };
}

const request = {
  botSessionId: "bot-1",
  itemNumber: 3,
  project: { id: 7, name: "device-relay", path: "/repo/device-relay" },
  spec: "Change the fixed sleep to wait for the relay event.",
};

test("a turn Main started dispatches with origin host", async () => {
  const { wiring, calls } = harness({ origins: { "bot-1:turn-mail": "host" } });
  await wiring.startWorker({ ...request, turnId: "turn-mail" });
  const dispatch = calls.find((call) => call.method === "botItems.startWorker");
  assert.equal(dispatch.params.origin, "host");
});

test("a turn the owner typed dispatches with origin owner", async () => {
  const { wiring, calls } = harness({ origins: { "bot-1:turn-typed": "owner" } });
  await wiring.startWorker({ ...request, turnId: "turn-typed" });
  const dispatch = calls.find((call) => call.method === "botItems.startWorker");
  assert.equal(dispatch.params.origin, "owner");
});

test("the turn is asked for by id, so an older turn cannot answer for a newer one", async () => {
  const asked = [];
  const wiring = createBotItemsWiring({
    runtimeState: {
      agentHostBridge: {
        agentHost: { startTurn: async () => ({ accepted: true, turn: { id: "t" } }) },
        queue: { push: async () => undefined },
      },
    },
    logger: { app: () => undefined },
    host: {
      call: async (method) =>
        method === "botItems.startWorker"
          ? { task: { id: "task-1", sessionId: "s-1" } }
          : {},
    },
    projects: async () => [],
    definitions: async () => [],
    turnOrigin: (botSessionId, turnId) => {
      asked.push([botSessionId, turnId]);
      return "owner";
    },
    announce: () => undefined,
  });
  await wiring.startWorker({ ...request, turnId: "turn-9" });
  assert.deepEqual(asked, [["bot-1", "turn-9"]]);
});

test("a dispatch names the roles Main can resolve right now, and does not check them itself", async () => {
  const { wiring, calls } = harness({ definitions: ["reviewer", "backend"] });
  await wiring.startWorker({ ...request, definition: "backend", permission: "auto" });
  const dispatch = calls.find((call) => call.method === "botItems.startWorker");
  assert.deepEqual(dispatch.params.definitions, ["reviewer", "backend"]);
  assert.equal(dispatch.params.definition, "backend");
  // The requested mode travels; the host narrows it. Main does not pre-chew it,
  // because a narrowed value here would hide which ceiling actually applied.
  assert.equal(dispatch.params.permission, "auto");
  assert.equal(dispatch.params.projectPath, "/repo/device-relay");
});

test("the worker's first turn starts in the session the host created", async () => {
  const pushed = [];
  const { wiring } = harness({ pushed });
  const started = await wiring.startWorker(request);
  // A `Task` serialises camelCase, so `sessionId` is the field a dispatch reads.
  assert.deepEqual(started, { taskId: "task-1", sessionId: "task-session-1" });
  assert.deepEqual(pushed, [
    { sessionId: "task-session-1", content: request.spec },
  ]);
});
