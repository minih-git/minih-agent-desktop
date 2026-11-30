import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const hostProcessEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");

/*
 * `tasks:changed` (spec 07-plugins/03 §tasks).
 *
 * Two kinds of recipient and no others: the plugin that created the task, and
 * every loaded plugin holding `tasks.read`. Both are told the same three facts
 * — the task, the stage, and when that stage began — and nothing about the
 * conversation. This suite starts at `deliverTaskChanged`, the one place a
 * stage change is fanned out, so the recipient set and the payload are what is
 * actually checked.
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

/** A plugin that reports every `tasks:changed` frame it receives. */
const RECORDER = `
module.exports = {
  async onLoad() {
    pi.events.on("tasks:changed", (event) => {
      void pi.ui.showToast(JSON.stringify(event));
    });
  },
};`;

function writePlugin(id, permissions) {
  const dir = mkdtempSync(join(tmpdir(), "pi-task-events-plugin-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: id,
      version: "0.0.1",
      main: "main.js",
      permissions,
    }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), RECORDER, "utf8");
  return dir;
}

function createRuntime(t) {
  const toasts = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    showToast: (message) => toasts.push(message),
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  // `notify` is the transport this fixture uses to see the frame a plugin
  // received; the handler itself needs no permission.
  return { runtime, toasts };
}

const frame = () => new Promise((resolve) => setTimeout(resolve, 25));

async function until(predicate, label) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (predicate()) return;
    await frame();
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("a stage change reaches its creator and every plugin that may read tasks", async (t) => {
  const { runtime, toasts } = createRuntime(t);
  await runtime.loadFromPath(writePlugin("acme.creator", ["tasks.manage", "notify"]));
  await runtime.loadFromPath(writePlugin("acme.reader", ["tasks.read", "notify"]));
  await runtime.loadFromPath(writePlugin("acme.blind", ["notify"]));

  runtime.deliverTaskChanged({
    taskId: "task-1",
    stage: "person/accept",
    stageChangedAt: 1_796_000_000_000,
    ownerPluginId: "acme.creator",
  });

  await until(() => toasts.length >= 2, "the two stage frames");
  // A third frame would be the blind plugin's or a duplicate.
  await frame();
  const frames = toasts.map((toast) => JSON.parse(toast));
  assert.equal(frames.length, 2, `received ${JSON.stringify(toasts)}`);
  for (const payload of frames) {
    assert.deepEqual(payload, {
      taskId: "task-1",
      stage: "person/accept",
      stageChangedAt: 1_796_000_000_000,
    });
  }
});

test("a plugin without tasks.read hears nothing about somebody else's task", async (t) => {
  const { runtime, toasts } = createRuntime(t);
  await runtime.loadFromPath(writePlugin("acme.blind", ["tasks.manage", "notify"]));

  // A task this plugin did not create: `tasks.manage` is not a licence to watch
  // the person's whole list.
  runtime.deliverTaskChanged({
    taskId: "task-2",
    stage: "working",
    stageChangedAt: 1_796_000_000_001,
    ownerPluginId: null,
  });

  await frame();
  await frame();
  assert.deepEqual(toasts, []);
});

test("an unloaded plugin is not a recipient", async (t) => {
  const { runtime, toasts } = createRuntime(t);
  await runtime.loadFromPath(writePlugin("acme.reader", ["tasks.read", "notify"]));
  await runtime.unload("acme.reader");

  runtime.deliverTaskChanged({
    taskId: "task-3",
    stage: "blocked",
    stageChangedAt: 1_796_000_000_002,
    ownerPluginId: "acme.reader",
  });

  await frame();
  await frame();
  assert.deepEqual(toasts, []);
});