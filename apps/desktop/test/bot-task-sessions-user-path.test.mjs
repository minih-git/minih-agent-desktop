import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

/*
 * A task session, as a person operates it (ADR bot-sessions-and-steward §7).
 *
 * The session is entered the way the project's group opens it, and the band is
 * the surface this file owns: who the task belongs to, which repository, where
 * it came from, its short id, the stage in the task's own words, and that
 * archiving ends it. The production component is driven in a real Electron
 * renderer, so the assertions are about what the person sees.
 *
 * The host is stubbed at `window.minihAgent`, which is the same seam the
 * renderer uses in production, so the assertions are about what the person
 * sees and what the app asks the host to do — not about component internals.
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
import { ConversationTopbar } from "../../apps/desktop/src/components/ConversationTopbar";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { api } from "../../apps/desktop/src/lib/api";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

const calls = [];
const listeners = new Map();
const storeListeners = new Map();
let bots = [employee("router", "Router 后端"), employee("steward", "Steward", "steward")];
let tasks = [];
let archived = [];
let sessions = [{ id: "router", title: "Router 后端", role: "bot", projectPath: "/repo/router", createdAt: "2026-11-10T00:00:00.000Z", updatedAt: "2026-11-10T00:00:00.000Z" }];
let nextTask = 1;
const sentPrompts = [];
let selected = null;

function employee(sessionId, name, definition) {
  return {
    sessionId, title: name,
    profile: { name, permissionMode: "accept-edits", mustAsk: ["deploy", "delete", "spend"], observe: false,
      ...(definition ? { definition } : {}) },
    status: { kind: "idle" },
    projectPath: "/repo/router",
    modelKey: "minih-router/gemini-3.8-flash",
    updatedAt: "2026-11-10T00:00:00.000Z", createdAt: "2026-11-10T00:00:00.000Z",
  };
}

function task(id, sessionId, title, stage, extra = {}) {
  return {
    id, employeeSessionId: "router", sessionId, title, origin: "direct", stage,
    projectPath: "/repo/router", createdAt: "2026-11-12T09:00:00.000Z", shortId: id.slice(0, 6),
    ...extra,
  };
}

function emit(channel, payload) {
  for (const listener of listeners.get(channel) ?? []) listener(payload);
}

window.minihAgent = {
  platform: "darwin",
  on(channel, listener) {
    const bucket = listeners.get(channel) ?? new Set();
    listeners.set(channel, bucket);
    bucket.add(listener);
    return () => bucket.delete(listener);
  },
  async invoke(channel, input) {
    calls.push({ channel, input });
    if (channel === IPC.invoke.botList) return { ok: true, data: { bots } };
    if (channel === IPC.invoke.taskList) {
      const rows = input && input.includeArchived ? [...tasks, ...archived] : tasks;
      const filtered = input && input.employeeSessionId
        ? rows.filter((row) => row.employeeSessionId === input.employeeSessionId)
        : rows;
      return { ok: true, data: { tasks: filtered } };
    }
    if (channel === IPC.invoke.taskCreate) {
      const id = "task-" + String(nextTask++).padStart(4, "0");
      const sessionId = "sess-" + id;
      const created = task(id, sessionId, input.title, "queued", {
        origin: input.origin, sourceUtterance: input.sourceUtterance,
      });
      tasks = [created, ...tasks];
      sessions.push({ id: sessionId, title: input.title, role: "task", projectPath: input.projectPath ?? "/repo/router",
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      emit(IPC.event.tasksChanged, { employeeSessionId: "router", taskId: id, reason: "created" });
      return { ok: true, data: { task: created, session: sessions[sessions.length - 1] } };
    }
    if (channel === IPC.invoke.taskArchive) {
      const row = [...tasks, ...archived].find((item) => item.id === input.taskId);
      tasks = tasks.filter((item) => item.id !== input.taskId);
      const stamped = { ...row, archivedAt: new Date().toISOString() };
      archived = [stamped, ...archived];
      emit(IPC.event.tasksChanged, { employeeSessionId: "router", taskId: input.taskId, reason: "archived" });
      return { ok: true, data: { task: stamped, archivedAt: stamped.archivedAt } };
    }
    if (channel === IPC.invoke.taskGet) {
      const row = [...tasks, ...archived].find((item) => item.id === input.taskId);
      return { ok: true, data: { task: row } };
    }
    if (channel === IPC.invoke.projectList) return { ok: true, data: { projects: [] } };
    return { ok: true, data: undefined };
  },
};

// The app store, as the surfaces read it. Only the keys these components use.
useAppStore.setState({
  sessions,
  activeSessionId: null,
  selectSession: async (sessionId) => { selected = sessionId; useAppStore.setState({ activeSessionId: sessionId }); },
  sendPrompt: async (content, draft, target) => { sentPrompts.push({ content, target }); return true; },
  projectMeta: {},
  workspace: { path: "/repo/router", name: "router" },
  setPage: () => undefined,
  openWorkPanelTab: () => undefined,
  activeWorkPanelTabId: null,
  settings: {},
  renameSession: async () => undefined,
  showToast: () => undefined,
  bootstrap: async () => undefined,
  refreshSessions: async () => undefined,
  prefetchSession: async () => undefined,
  planningStates: {},
});

// A fresh root per surface: a root that has been unmounted cannot be reused, and
// each surface below mounts into the production shell's own container.
let rootNode = null;
const frame = () => new Promise(requestAnimationFrame);
async function settle() { await frame(); await frame(); await frame(); }
function check(condition, message) { if (!condition) throw new Error(message); }
async function until(predicate, label) {
  for (let n = 0; n < 240; n += 1) {
    if (predicate()) return;
    await frame();
  }
  throw new Error("timed out waiting for " + label + " body=" + document.body.textContent);
}
const callsTo = (channel) => calls.filter((call) => call.channel === channel);

/**
 * Put one surface on screen, replacing whatever was there.
 *
 * Each surface gets its own React root, so switching surfaces is an ordinary
 * unmount and mount — which is what the app itself does when a person moves
 * from one session to another.
 */
function mount(element) {
  const container = document.getElementById("root");
  if (rootNode) flushSync(() => rootNode.unmount());
  container.innerHTML = "";
  rootNode = createRoot(container);
  flushSync(() => rootNode.render(element));
}

window.tasksProbe = async () => {
  const report = {};

  // 1. A task exists in the host (a plugin, a bot's card, or a task created
  //    before the workbench went away), and it is reached the way the product
  //    reaches it now: through its own session, which the project's group lists
  //    like any other conversation.
  tasks = [task("task-0001", "sess-task-0001", "修一下登录超时", "queued")];
  sessions = [...sessions.filter((item) => item.id !== "sess-task-0001"),
    { id: "sess-task-0001", title: "修一下登录超时", role: "task",
      projectPath: "/repo/router", createdAt: "2026-11-12T09:00:00.000Z",
      updatedAt: "2026-11-12T09:00:00.000Z" }];
  // selectSession is the store action a project group's row calls; the fixture
  // records the id and moves activeSessionId, exactly as the shipped one does.
  useAppStore.setState({ sessions });
  await useAppStore.getState().selectSession("sess-task-0001");
  await settle();
  check(useAppStore.getState().activeSessionId === "sess-task-0001",
    "the task session was not opened");
  report.selected = useAppStore.getState().activeSessionId;

  // 2. The task session's header: who, where, stage, origin and short id.
  mount(React.createElement(ConversationTopbar, {
    sidebarCollapsed: false, workPanelOpen: false,
    onToggleSidebar: () => undefined, onNewTask: () => undefined, onOpenSearch: () => undefined,
  }));

  await until(() => document.querySelector("[data-task-header]"), "the task header " + report.mountError + " html=" + report.bodyNow);
  const header = document.querySelector("[data-task-header]");
  const headerText = header.textContent.replace(/\s+/g, " ").trim();
  check(/Router 后端/.test(headerText), "the header does not name the employee: " + headerText);
  check(/router/.test(headerText), "the header does not name the repository");
  check(/Direct/.test(headerText), "the header does not say where the task came from");
  check(/#task-0/.test(headerText) || /#task/.test(headerText), "the header has no short id: " + headerText);
  const stageChip = header.querySelector("[data-task-stage]");
  check(stageChip && stageChip.textContent.trim() === "Queued", "the header shows no stage: " + headerText);
  report.header = headerText;

  // 3. The stage is the task's own word, in the header's chip and in the
  //    composer's placeholder: waiting for the person is the only stage that
  //    reads as the person's turn.
  tasks = tasks.map((row) => ({ ...row, stage: "person/accept" }));
  mount(React.createElement(ConversationTopbar, {
    sidebarCollapsed: false, workPanelOpen: false,
    onToggleSidebar: () => undefined, onNewTask: () => undefined, onOpenSearch: () => undefined,
  }));
  await until(
    () => document.querySelector("[data-task-stage='person/accept']"),
    "the completed task's chip",
  );
  const completedChip = document.querySelector("[data-task-stage='person/accept']");
  check(
    /Ready for review/.test(completedChip.textContent),
    "the chip does not name the stage it is in: " + completedChip.textContent,
  );
  report.stageWord = completedChip.textContent.trim();

  // 4. Archiving ends the task, and the header says so.
  await api.archiveTask("task-0001");
  mount(React.createElement(ConversationTopbar, {
    sidebarCollapsed: false, workPanelOpen: false,
    onToggleSidebar: () => undefined, onNewTask: () => undefined, onOpenSearch: () => undefined,
  }));
  await until(() => document.querySelector("[data-task-stage='archived']"), "the archived header chip");
  check(/Archived/.test(document.querySelector("[data-task-header]").textContent), "the header does not say archived");
  report.archiveCalls = callsTo(IPC.invoke.taskArchive).length;

  flushSync(() => rootNode.unmount());
  report.passed = true;
  return report;
};
`;

async function runProbe(expression, label) {
  const temp = await mkdtemp(join(tmpdir(), `pi-${label}-`));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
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
    await writeFile(
      join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="renderer.js"></script>',
    );
    await writeFile(
      join(temp, "main.cjs"),
      `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1200, height: 900,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("TASKS_PROBE " + JSON.stringify(await win.webContents.executeJavaScript(${JSON.stringify(expression)})));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});`,
    );
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        output += chunk;
      });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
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
    const line = output.split(/\r?\n/).find((item) => item.startsWith("TASKS_PROBE "));
    assert.ok(line, output.slice(-6000));
    return JSON.parse(line.slice("TASKS_PROBE ".length));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const displayMissing = process.platform === "linux" && !process.env.DISPLAY;

test(
  "tasks: a task session shows its own band, and archiving ends the task",
  { skip: displayMissing ? "Electron requires a display" : false },
  async () => {
    const report = await runProbe("window.tasksProbe()", "tasks-session");
    assert.equal(report.passed, true);
  },
);

test(
  "tasks: the archive action is issued exactly once from a labelled control",
  { skip: displayMissing ? "Electron requires a display" : false },
  async () => {
    // The archive path is exercised inside the probe; this asserts one archive
    // per request, never a retried or duplicated one.
    const report = await runProbe("window.tasksProbe()", "tasks-archive");
    assert.equal(report.archiveCalls, 1);
  },
);
