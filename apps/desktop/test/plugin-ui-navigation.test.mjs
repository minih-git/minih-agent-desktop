import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const hostProcessEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { normalizePluginOpenSessionInput, normalizePluginOpenViewInput } = await import(
  "../electron/main/plugin-ui-navigation.ts"
);
const { pluginViewTarget } = await import("../../../packages/shared/src/notification-sessions.ts");

/*
 * `pi.ui.openSession` and `pi.ui.openView` (spec 07-plugins/03 §ui).
 *
 * A plugin page's own click is the only source of these two calls: the panel
 * bridge accepts them, the plugin process refuses them, and the host decides
 * whether the target exists before the shell moves at all. Every check below
 * starts at one of those two boundaries, because that is where the authority
 * lives — not in the plugin's own page.
 */

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return {
    postMessage: (message) => {
      if (child.connected) child.send(message);
    },
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

const MANIFEST_VIEWS = [
  { id: "board", title: "Board", entry: "views/board.html", placement: "sidebar" },
  { id: "inspector", title: "Inspector", entry: "views/inspector.html", placement: "panel" },
];

/** One throwaway plugin; `main` is the plugin process's own entry source. */
function writePlugin(id, permissions, main = "module.exports = { async onLoad() {} };") {
  const dir = mkdtempSync(join(tmpdir(), "pi-ui-navigation-plugin-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: id,
      version: "0.0.1",
      main: "main.js",
      permissions,
      contributes: { views: MANIFEST_VIEWS },
    }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), main, "utf8");
  mkdirSync(join(dir, "views"), { recursive: true });
  writeFileSync(join(dir, "views/board.html"), "<!doctype html><p>board</p>", "utf8");
  writeFileSync(join(dir, "views/inspector.html"), "<!doctype html><p>inspector</p>", "utf8");
  return dir;
}

/** The broker's own answer to "which task owns this conversation". */
function taskLedger(tasksBySession) {
  return {
    call: async () => {
      throw new Error("tasks.call is not part of this fixture");
    },
    sessionTask: async (_pluginId, sessionId) => {
      const taskId = tasksBySession[sessionId];
      if (!taskId) {
        throw Object.assign(new Error("NOT_FOUND: task"), { code: "NOT_FOUND" });
      }
      return taskId;
    },
  };
}

function createRuntime(t, { tasksBySession = { "task-session": "task-1" } } = {}) {
  const activations = [];
  const toasts = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    pluginTasks: taskLedger(tasksBySession),
    activatePluginUi: (target) => activations.push(target),
    showToast: (message) => toasts.push(message),
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  return { runtime, activations, toasts };
}

// ---- input bounds ------------------------------------------------------------

test("a session jump names one bounded session id", () => {
  assert.deepEqual(normalizePluginOpenSessionInput({ sessionId: "s-1" }), { sessionId: "s-1" });
  for (const input of [undefined, {}, { sessionId: "" }, { sessionId: 7 }, { sessionId: "x".repeat(257) }]) {
    assert.throws(
      () => normalizePluginOpenSessionInput(input),
      (error) => error.code === "INVALID_ARGUMENT",
      `accepted ${JSON.stringify(input)}`,
    );
  }
});

test("a view jump resolves only the calling plugin's own declarations", () => {
  const manifest = { contributes: { views: MANIFEST_VIEWS } };
  const local = (raw) => normalizePluginOpenViewInput(raw, "acme.board", manifest);

  assert.deepEqual(local({ viewId: "board" }), { viewId: "board" });
  // The namespaced form the work panel and `notify.center` links already use.
  assert.deepEqual(local({ viewId: "acme.board/inspector" }), { viewId: "inspector" });

  for (const raw of [
    { viewId: "nope" },
    // Another plugin's namespace is "not yours" and has to read the same as
    // "not there", so the call cannot probe what else is installed.
    { viewId: "acme.other/board" },
    { viewId: "acme.board/" },
    {},
    "board",
  ]) {
    assert.throws(
      () => local(raw),
      (error) => error.code === "INVALID_ARGUMENT",
      `accepted ${JSON.stringify(raw)}`,
    );
  }
});

// ---- the panel bridge --------------------------------------------------------

test("a task's conversation opens for a plugin that may read tasks", async (t) => {
  const { runtime, activations } = createRuntime(t);
  await runtime.loadFromPath(writePlugin("acme.board", ["tasks.read", "ui.view"]));

  const answer = await runtime.invokePanelBridge("acme.board", "ui.openSession", {
    sessionId: "task-session",
  });

  assert.deepEqual(answer, { ok: true });
  assert.deepEqual(activations, [{ kind: "session", sessionId: "task-session" }]);
});

test("a conversation no task owns is NOT_FOUND, and the shell never moves", async (t) => {
  const { runtime, activations } = createRuntime(t);
  await runtime.loadFromPath(writePlugin("acme.board", ["tasks.read", "ui.view"]));

  await assert.rejects(
    () => runtime.invokePanelBridge("acme.board", "ui.openSession", { sessionId: "chat-1" }),
    (error) => {
      assert.equal(error.code, "NOT_FOUND");
      return true;
    },
  );
  assert.deepEqual(activations, []);
});

test("opening a session needs tasks.read", async (t) => {
  const { runtime, activations } = createRuntime(t);
  await runtime.loadFromPath(writePlugin("acme.board", ["ui.view"]));

  await assert.rejects(
    () => runtime.invokePanelBridge("acme.board", "ui.openSession", { sessionId: "task-session" }),
    (error) => {
      assert.equal(error.code, "PERMISSION_DENIED");
      return true;
    },
  );
  assert.deepEqual(activations, []);
});

test("a declared view opens by its local or namespaced id", async (t) => {
  const { runtime, activations } = createRuntime(t);
  await runtime.loadFromPath(writePlugin("acme.board", ["tasks.read", "ui.view"]));

  await runtime.invokePanelBridge("acme.board", "ui.openView", { viewId: "board" });
  await runtime.invokePanelBridge("acme.board", "ui.openView", { viewId: "acme.board/inspector" });

  assert.deepEqual(activations, [
    { kind: "view", pluginId: "acme.board", viewId: "board" },
    { kind: "view", pluginId: "acme.board", viewId: "inspector" },
  ]);
});

test("an undeclared or foreign view id is INVALID_ARGUMENT", async (t) => {
  const { runtime, activations } = createRuntime(t);
  await runtime.loadFromPath(writePlugin("acme.board", ["tasks.read", "ui.view"]));

  for (const viewId of ["settings", "acme.other/board", "acme.board/missing"]) {
    await assert.rejects(
      () => runtime.invokePanelBridge("acme.board", "ui.openView", { viewId }),
      (error) => {
        assert.equal(error.code, "INVALID_ARGUMENT");
        return true;
      },
      viewId,
    );
  }
  assert.deepEqual(activations, []);
});

test("opening a view needs ui.view", async (t) => {
  const { runtime, activations } = createRuntime(t);
  await runtime.loadFromPath(writePlugin("acme.board", ["tasks.read"]));

  await assert.rejects(
    () => runtime.invokePanelBridge("acme.board", "ui.openView", { viewId: "board" }),
    (error) => {
      assert.equal(error.code, "PERMISSION_DENIED");
      return true;
    },
  );
  assert.deepEqual(activations, []);
});

// ---- the plugin process ------------------------------------------------------

test("the plugin process cannot open a surface: it has no click to stand for", async (t) => {
  const { runtime, activations, toasts } = createRuntime(t);
  const dir = writePlugin(
    "acme.service",
    ["tasks.read", "ui.view", "notify"],
    `module.exports = {
      async onLoad() {
        for (const call of [
          () => pi.ui.openSession({ sessionId: "task-session" }),
          () => pi.ui.openView({ viewId: "board" }),
        ]) {
          try {
            await call();
            await pi.ui.showToast("ALLOWED");
          } catch (error) {
            await pi.ui.showToast(String(error.code));
          }
        }
      },
    };`,
  );
  await runtime.loadFromPath(dir);

  assert.deepEqual(toasts, ["PERMISSION_DENIED", "PERMISSION_DENIED"]);
  assert.deepEqual(activations, []);
});

// ---- the renderer's second check ---------------------------------------------

test("the renderer resolves a view against what is registered right now", () => {
  const views = [
    {
      pluginId: "acme.board",
      viewId: "board",
      ref: "acme.board/board",
      title: "Board",
      pluginName: "Board",
      order: 0,
      placement: "sidebar",
    },
  ];

  assert.deepEqual(pluginViewTarget("acme.board", "board", views), {
    kind: "view",
    pluginId: "acme.board",
    viewId: "board",
    ref: "acme.board/board",
    placement: "sidebar",
  });
  // Disabled, uninstalled, or replaced between the click and the jump.
  assert.equal(pluginViewTarget("acme.board", "gone", views), null);
  assert.equal(pluginViewTarget("acme.other", "board", views), null);
});