import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import ts from "typescript";

/*
 * What Main hands the host when it dispatches a worker for an item.
 *
 * The permission ceiling is the host's, and `bot_items_dispatch_tests` proves it
 * against the task session's own row. What only Main can prove is the shape of
 * the request: the role names it can resolve right now, the mode the model asked
 * for (unnarrowed, so the host's answer shows which ceiling applied), and the
 * worker's first turn opening in the session the host created.
 *
 * One thing this file asserts by absence: a dispatch names no `origin`. The host
 * reads who typed the words from its own turn row, so Main has nothing to claim
 * and nothing to get wrong — that path, and the renderer's inability to inject
 * it, is `bot-turn-origin.test.mjs`.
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
function harness({ definitions = ["reviewer"], pushed = [] } = {}) {
  const calls = [];
  const wiring = createBotItemsWiring({
    runtimeState: {
      agentHostBridge: {
        agentHost: {
          startTurn: async () => ({ accepted: true, turn: { id: "turn-started" } }),
          startHostTurn: async () => ({ accepted: true, turn: { id: "turn-started" } }),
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

test("a dispatch claims no origin, because the host reads it from its own turn row", async () => {
  const { wiring, calls } = harness();
  await wiring.startWorker(request);
  const dispatch = calls.find((call) => call.method === "botItems.startWorker");
  assert.equal("origin" in dispatch.params, false);
});

test("the worker's first turn starts in the session the host created", async () => {
  const pushed = [];
  const { wiring } = harness({ pushed });
  const started = await wiring.startWorker(request);
  // A `Task` serialises camelCase, so `sessionId` is the field a dispatch reads.
  assert.deepEqual(started, { taskId: "task-1", sessionId: "task-session-1" });
  assert.deepEqual(pushed, [{ sessionId: "task-session-1", content: request.spec }]);
});