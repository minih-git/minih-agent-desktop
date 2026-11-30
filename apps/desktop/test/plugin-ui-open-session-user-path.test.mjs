import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary, scaledTimeout } from "../../../scripts/e2e/boot.mjs";
import { loadStyles } from "./helpers/styles.mjs";

/*
 * A plugin page's click that opens a task's conversation (spec 07-plugins/03
 * §ui, `pi.ui.openSession`).
 *
 * Main has already said yes by the time this runs: the plugin holds
 * `tasks.read` and the session belongs to a task's ledger row. What this test
 * proves is the half only a real renderer can show — that the shell performs
 * the jump the sidebar performs, so the conversation on screen changes and the
 * full-page view the person was on is left behind.
 *
 * The plugin's own page is the source of the click: the fixture emits the event
 * Main sends in exactly that shape (`{ kind: "session", sessionId }`), which is
 * what the panel bridge call ends up as.
 */

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@minih-agent/i18n";
import { IPC } from "@minih-agent/shared";
import { Sidebar } from "../../apps/desktop/src/components/Sidebar";
import { usePluginUiActivation } from "../../apps/desktop/src/features/plugins/usePluginUiActivation";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

const listeners = new Map();
const unexpected = [];
const toasts = [];
function emit(channel, payload) {
  for (const listener of listeners.get(channel) ?? []) listener(payload);
}

const stamp = "2026-11-12T09:00:00.000Z";
const sessions = [
  { id: "chat-alpha", title: "Alpha conversation", role: "user", projectPath: "/repo/app",
    createdAt: stamp, updatedAt: stamp },
  { id: "task-beta", title: "Fix the login timeout", role: "task", projectPath: "/repo/app",
    createdAt: stamp, updatedAt: stamp },
];

window.minihAgent = {
  platform: "linux",
  on(channel, listener) {
    const bucket = listeners.get(channel) ?? new Set();
    listeners.set(channel, bucket);
    bucket.add(listener);
    return () => bucket.delete(listener);
  },
  invoke(channel, input) {
    if (channel === IPC.invoke.botList) return Promise.resolve({ ok: true, data: { bots: [] } });
    if (channel === IPC.invoke.taskList) return Promise.resolve({ ok: true, data: { tasks: [] } });
    unexpected.push({ channel, input });
    // A conversation's body is not what this test is about: the jump is.
    return Promise.resolve({ ok: true, data: { messages: [], messageStart: 0, hasMoreBefore: false } });
  },
};

useAppStore.setState({
  sessions,
  activeSessionId: "chat-alpha",
  // The person is looking at a full-page plugin view, which is what a sidebar
  // entry opens and what a jump to a conversation has to leave behind.
  page: "pluginView",
  pluginViewRef: "acme.board/board",
  projectMeta: {},
  openProjects: [],
  openProjectPaths: [],
  workspace: { path: "/repo/app", name: "app" },
  activeProjectPath: "/repo/app",
  settings: { theme: "light", defaultMode: "agent", enterToSend: true, onboardingDismissed: true },
  settingsTab: "general",
  providers: [],
  version: { version: "1.2.0" },
  showToast: (message) => { toasts.push(message); },
});

/** The shell hook, mounted where the app shell mounts it. */
function Activation() {
  usePluginUiActivation();
  return null;
}

const container = document.getElementById("root");
const node = createRoot(container);
flushSync(() => node.render(React.createElement("div", { className: "shell" },
  React.createElement(Sidebar, {
    onToggleSidebar: () => {}, sidebarToggleShortcut: "Ctrl+B", sidebarWidth: 275,
    onWidthChange: () => {}, onWidthCommit: () => {},
  }),
  React.createElement(Activation))));

const frame = () => new Promise(requestAnimationFrame);
async function settle() { await frame(); await frame(); await frame(); }
function check(value, message) { if (!value) throw new Error(message); }
async function until(predicate, label) {
  for (let n = 0; n < 240; n += 1) {
    if (predicate()) return;
    await frame();
  }
  throw new Error("timed out waiting for " + label + " active=" +
    useAppStore.getState().activeSessionId + " body=" + document.body.textContent);
}
const row = (id) => document.querySelector('[data-sidebar-session-row="' + id + '"]');
const activeRow = () => document.querySelector("[data-sidebar-session-row].active");

window.pluginUiOpenSessionProbe = async ({ theme }) => {
  document.documentElement.dataset.theme = theme;
  await settle();
  const report = { theme };

  // The person is on the plugin's own full-page view, so no conversation row is
  // current yet — that is exactly what the plugin's button is about to change.
  await until(() => row("chat-alpha") && row("task-beta"), "both sidebar rows");
  check(!activeRow(), "a conversation already read as current under the plugin page");
  report.before = useAppStore.getState().activeSessionId;

  // The click in the plugin's own page, as Main delivers it.
  check((listeners.get(IPC.event.pluginUiActivate)?.size ?? 0) > 0,
    "the shell never subscribed to plugin page activations");
  flushSync(() => emit(IPC.event.pluginUiActivate, { kind: "session", sessionId: "task-beta" }));

  await until(() => useAppStore.getState().activeSessionId === "task-beta", "the jump");
  await settle();

  // What the person sees: the task's row is the current one, the previous row
  // is not, and they are back on the conversation page rather than the plugin's
  // full-page view.
  check(row("task-beta").classList.contains("active"), "the task conversation is not the current row");
  check(!row("chat-alpha").classList.contains("active"), "the previous conversation stayed current");
  check(activeRow()?.getAttribute("data-sidebar-session-row") === "task-beta",
    "a different row reads as current");
  const page = useAppStore.getState().page;
  check(page === "chat", "the jump left the full-page plugin view on screen: page=" + page);
  check(toasts.length === 0, "the jump reported a failure: " + toasts.join(" | "));

  report.after = useAppStore.getState().activeSessionId;
  report.row = row("task-beta").textContent.replace(/\s+/g, " ").trim();
  report.page = page;
  // Left mounted: the window screenshots this state, the row the person lands on.
  return report;
};
`;

test("a plugin page opens a task's conversation through the shell's own jump", {
  timeout: scaledTimeout(90_000),
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.plugin-ui-open-session-"));
  const shots = process.env.PI_SCRATCH_DIR ?? temp;
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm",
      jsx: "automatic", define: { "process.env.NODE_ENV": '"development"' },
      loader: { ".png": "file" },
      alias: {
        "@minih-agent/i18n": join(root, "packages/i18n/src"),
        "@minih-agent/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "renderer.css"),
      (await loadStyles()).replace(/@theme(?: inline)?\s*\{/g, ":root {"));
    await writeFile(join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><style>html,body,#root{height:100%;margin:0}#root .shell{display:flex;height:100%}.sidebar{--ds-sidebar-width:275px;width:275px;height:100%}</style><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const fs = require("node:fs/promises");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 620,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  try {
    const results = [];
    for (const theme of ["light", "dark"]) {
      await win.loadFile(path.join(__dirname, "index.html"));
      const report = await win.webContents.executeJavaScript(
        "window.pluginUiOpenSessionProbe(" + JSON.stringify({ theme }) + ")");
      const image = await win.webContents.capturePage();
      await fs.writeFile(path.join(${JSON.stringify(shots)}, "plugin-ui-open-session-" + theme + ".png"), image.toPNG());
      results.push(report);
    }
    console.log("PLUGIN_UI_OPEN_SESSION " + JSON.stringify(results));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), scaledTimeout(75_000));
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(code, 0, output.slice(-6000));
    const line = output.split(/\r?\n/).find((entry) => entry.startsWith("PLUGIN_UI_OPEN_SESSION "));
    assert.ok(line, output.slice(-6000));
    const results = JSON.parse(line.slice("PLUGIN_UI_OPEN_SESSION ".length));
    assert.equal(results.length, 2);
    for (const report of results) {
      assert.equal(report.before, "chat-alpha", `${report.theme}: the jump started somewhere else`);
      assert.equal(report.after, "task-beta", `${report.theme}: the jump did not arrive`);
      assert.equal(report.page, "chat", `${report.theme}: the full-page view stayed on screen`);
      assert.match(report.row, /Fix the login timeout/, `${report.theme}: the row does not name the task`);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});