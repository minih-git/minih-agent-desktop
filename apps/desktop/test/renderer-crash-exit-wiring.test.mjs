/**
 * The crash-loop exits, proven through the real adapter rather than the helper
 * alone: `createRendererCrashRecoveryForApp` is what `index.ts` calls, and the
 * bug this pins is that its Quit answer ran `app.quit()` without marking the
 * ordinary quit as already confirmed.
 *
 * With that mark missing, `before-quit` shows the ordinary quit confirmation.
 * Cancelling it resets the flag, leaves a dead renderer, and no further
 * `render-process-gone` ever arrives — the permanent black window the crash-loop
 * policy exists to remove.
 *
 * Only `electron` is stubbed; the adapter and the policy under test are the
 * production modules.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// `vite` comes from the app's own install, resolved from the app package.
const { createServer } = createRequire(new URL("../package.json", import.meta.url))("vite");

const ELECTRON_STUB = "\0renderer-crash-electron-stub";

/** The `electron` surface this adapter touches, recording what it was asked. */
const ELECTRON_STUB_SOURCE = `
  export const calls = (globalThis.__rendererCrashCalls ??= { order: [], dialogResponse: 0 });
  export const app = {
    relaunch: () => calls.order.push("relaunch"),
    quit: () => calls.order.push("quit"),
  };
  export const dialog = {
    showMessageBox: async () => {
      calls.order.push("dialog");
      return { response: calls.dialogResponse };
    },
  };
`;

async function loadAdapter(t, { dialogResponse = 0 } = {}) {
  const server = await createServer({
    root: ROOT,
    configFile: false,
    plugins: [
      {
        name: "renderer-crash-electron-test-stub",
        enforce: "pre",
        resolveId(id) {
          return id === "electron" ? ELECTRON_STUB : null;
        },
        load(id) {
          return id === ELECTRON_STUB ? ELECTRON_STUB_SOURCE : null;
        },
      },
    ],
    ssr: { noExternal: ["electron"] },
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => server.close());
  const calls = (globalThis.__rendererCrashCalls = {
    order: [],
    dialogResponse,
  });
  const adapter = await server.ssrLoadModule(
    "/electron/main/renderer-crash-recovery.ts",
  );
  return { adapter, calls };
}

/** The window surface `watch()` registers on. */
function windowStub() {
  const handlers = new Map();
  return {
    handlers,
    isDestroyed: () => false,
    webContents: {
      on: (event, handler) => handlers.set(event, handler),
      isDestroyed: () => false,
      reload: () => {},
    },
  };
}

/** Fire one crashed renderer exit. */
function crash(window) {
  window.handlers.get("render-process-gone")({}, { reason: "crashed", exitCode: 5 });
}

/** A directory whose marker says the previous launch restarted for this reason. */
async function relaunchedDataDir(t) {
  const dataDir = await mkdtemp(join(tmpdir(), "renderer-crash-wiring-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await writeFile(
    join(dataDir, "renderer-crash-relaunch.json"),
    JSON.stringify({ at: Date.now() - 30_000, reason: "crashed" }),
    "utf8",
  );
  return dataDir;
}

async function emptyDataDir(t) {
  const dataDir = await mkdtemp(join(tmpdir(), "renderer-crash-wiring-plain-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  return dataDir;
}

function silence() {
  return { app: () => {} };
}

test("the guard's Quit answer marks the quit as confirmed before it runs", async (t) => {
  const { adapter, calls } = await loadAdapter(t, { dialogResponse: 0 });
  const confirmations = [];
  const recovery = adapter.createRendererCrashRecoveryForApp({
    dataDir: await relaunchedDataDir(t),
    launchStartedAt: Date.now() - 1_000,
    getLocale: () => "en",
    quitting: () => false,
    logger: silence(),
    confirmQuit: () => confirmations.push("confirm"),
  });
  const window = windowStub();
  recovery.watch(window, () => false, () => true);

  for (let index = 0; index < 3; index++) crash(window);
  // The dialog resolves asynchronously; settling the microtask queue is enough.
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(calls.order, ["dialog", "quit"], "the guard answered Quit");
  assert.deepEqual(
    confirmations,
    ["confirm"],
    "the quit was marked as confirmed before app.quit() ran",
  );
});

test("a restart still confirms the quit, then requests the new process, then quits", async (t) => {
  const { adapter, calls } = await loadAdapter(t);
  const confirmations = [];
  const recovery = adapter.createRendererCrashRecoveryForApp({
    dataDir: await emptyDataDir(t),
    launchStartedAt: Date.now(),
    getLocale: () => "en",
    quitting: () => false,
    logger: silence(),
    confirmQuit: () => confirmations.push("confirm"),
  });
  const window = windowStub();
  recovery.watch(window, () => false, () => true);

  for (let index = 0; index < 3; index++) crash(window);

  assert.deepEqual(confirmations, ["confirm"], "the quit is confirmed first");
  assert.deepEqual(calls.order, ["relaunch", "quit"], "relaunch precedes quit");
});
