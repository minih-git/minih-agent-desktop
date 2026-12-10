import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

/*
 * Accepting finished work, through a real click (employee mode 0.5 slice 4b).
 *
 * A task waiting for `person/accept` shows its completion card above the
 * composer; after the one click that ends the wait the card must read as
 * accepted — quieter, no second offer, and saying what happens next — because a
 * bot's row stopped carrying that count when the workbench was removed.
 *
 * The renderer is the real one: the shipped components, the same hooks, the
 * same IPC bridge shape the preload exposes. The host is scripted because this
 * is about what the renderer does with an answer, not about SQLite; the host's
 * own rules are proven in host-core.
 */

const root = repositoryRoot();
const { build: bundle } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@minih-agent/i18n";
import { IPC } from "@minih-agent/shared";
import { TaskCompletionCardForSession } from "../../apps/desktop/src/features/bots/TaskWaitingDock";

await i18n.use(initReactI18next).init({ lng: "zh-CN", keySeparator: false,
  resources: { "zh-CN": { translation: flattenCatalog(catalogs["zh-CN"]) } },
  interpolation: { escapeValue: false } });

const steward = {
  sessionId: "steward", title: "Super Agent",
  profile: { name: "Super Agent", permissionMode: "ask", mustAsk: [], observe: false },
  status: { kind: "idle" }, projectPath: "/repo/Minih-Agent-Desktop",
  updatedAt: "2026-11-13T02:00:00.000Z", createdAt: "2026-11-01T00:00:00.000Z",
};
const router = {
  sessionId: "router", title: "Router 后端",
  profile: { name: "Router 后端", permissionMode: "accept-edits", mustAsk: [], observe: false },
  status: { kind: "idle" }, projectPath: "/repo/Minih-Router",
  updatedAt: "2026-11-13T02:00:00.000Z", createdAt: "2026-11-01T00:00:00.000Z",
};
const bots = [steward, router];

const result = {
  status: "ready",
  summary: "登录超时改成 30s。",
  acceptance: [{ criterion: "有能复现的失败用例", met: true }],
  leftovers: [],
  reportedAt: "2026-11-13T03:00:00.000Z",
};
const task = {
  id: "task-done", employeeSessionId: "router", sessionId: "sess-done",
  title: "修一下登录超时", origin: "direct", stage: "person/accept",
  projectPath: "/repo/Minih-Agent-Desktop", shortId: "a1b2c3",
  createdAt: "2026-11-13T01:00:00.000Z", workspaceStatus: "ready",
  deliveryMode: "pr", workspaceBranch: "fix/login-timeout", result,
};
const checks = {
  "task-done": { canMerge: true, prUrl: "https://github.com/minih-git/minih-agent-desktop/pull/255",
    checks: { total: 6, passed: 6, pending: 0, failed: [] },
    changes: { commits: [{ sha: "8450f4b0", subject: "fix(bot): 启动时不读任务列表" }], files: 2, truncated: false },
    elapsedMs: 40 * 60_000 },
};

const state = { tasks: [task], acceptCalls: [] };
const listeners = new Map();

window.minihAgent = {
  platform: "darwin",
  channels: IPC,
  on(channel, listener) {
    const list = listeners.get(channel) ?? [];
    list.push(listener);
    listeners.set(channel, list);
    return () => {
      listeners.set(channel, (listeners.get(channel) ?? []).filter((entry) => entry !== listener));
    };
  },
  async invoke(channel, input) {
    if (channel === IPC.invoke.botList) return { ok: true, data: { bots } };
    if (channel === IPC.invoke.taskList) return { ok: true, data: { tasks: state.tasks } };
    if (channel === IPC.invoke.taskCardList) return { ok: true, data: { drafts: [] } };
    if (channel === IPC.invoke.taskDeliveryCheck) {
      return { ok: true, data: checks[input.taskId] ?? { canMerge: false, reason: "pr-missing" } };
    }
    if (channel === IPC.invoke.taskAccept) {
      state.acceptCalls.push(input.taskId);
      state.tasks = state.tasks.map((entry) =>
        entry.id === input.taskId ? { ...entry, acceptedAt: "2026-11-13T04:00:00.000Z" } : entry);
      return { ok: true, data: { task: state.tasks.find((entry) => entry.id === input.taskId) } };
    }
    return { ok: false, error: { code: "UNEXPECTED", message: "unexpected channel " + channel } };
  },
};

const frame = () => new Promise(requestAnimationFrame);
async function settle(count) { for (let n = 0; n < (count || 3); n += 1) await frame(); }
async function until(predicate, label) {
  for (let n = 0; n < 400; n += 1) {
    const value = predicate();
    if (value) return value;
    await frame();
  }
  throw new Error("timed out waiting for " + label + ": " + document.body.textContent);
}

let rootNode = null;
function mount(element) {
  const container = document.getElementById("root");
  if (rootNode) { flushSync(() => rootNode.unmount()); rootNode = null; }
  container.innerHTML = "";
  rootNode = createRoot(container);
  flushSync(() => rootNode.render(element));
}

function cardShell() {
  return React.createElement("div", { className: "app-shell" },
    React.createElement("section", { className: "main-pane" },
      React.createElement("div", { className: "composer-dock composer-dock-docked" },
        React.createElement("div", { className: "composer-stack" },
          React.createElement(TaskCompletionCardForSession, { sessionId: "sess-done" })))));
}

window.shot = {
  /**
   * Accept finished work, clicked once.
   *
   * The task is entered from its own session, the way the project group's row
   * opens it; the card above the composer is where the decision lives, so the
   * assertions are on what the card says before and after the click and on what
   * the app asked the host to do.
   */
  async acceptClearsAttention() {
    try {
      state.tasks = [task];
      state.acceptCalls = [];
      mount(cardShell());
      await until(() => document.querySelector("[data-completion-accept]"), "the 只接受 button");
      const card = document.querySelector("[data-task-completion]");
      if (card.getAttribute("data-completion-accepted") !== "false") {
        throw new Error("the card already read as accepted before the click");
      }
      // The card asks the host whether the work can be merged; it may only offer
      // the accept button once that answer is in.
      await until(
        () => document.querySelector("[data-completion-can-merge='true']"),
        "the card to read as mergeable before the click",
      );
      const button = document.querySelector("[data-completion-accept]");
      if (button.disabled) throw new Error("the 只接受 button is disabled");
      flushSync(() => button.click());
      await until(() => state.acceptCalls.length === 1, "the host to be asked to accept");
      // Accepting is not archiving: the card stays, quieter, and says so.
      await until(
        () => document.querySelector("[data-completion-accepted='true']"),
        "the card to read as accepted",
      );
      const note = document.querySelector("[data-completion-accepted-note]");
      if (!note) throw new Error("the accepted card does not explain what happened next");
      // The offer stays on screen but is spent: a second click cannot accept
      // the same task twice.
      const spent = document.querySelector("[data-completion-accept]");
      if (!spent || !spent.disabled) {
        throw new Error("the accepted card still offers a working 只接受 button");
      }
      return { ok: true, accepted: state.acceptCalls };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  },
};
`;

/** Run one Electron child and resolve with its exit code, forwarding its output. */
function spawnProcess(binary, args) {
  const { spawn } = createRequire(import.meta.url)("node:child_process");
  const child = spawn(binary, args, { stdio: ["ignore", "inherit", "inherit"], env: process.env });
  return new Promise((resolve) => child.on("exit", (code) => resolve(code ?? 1)));
}

/** Boot one window on the fixture, run `action`, and fail with its own words. */
async function runAction(action) {
  const workDir = await mkdtemp(join(tmpdir(), "pi-bot-completion-path-"));
  const workletStub = join(workDir, "pcm-worklet-stub.js");
  await writeFile(workletStub, 'export default "";\n');
  await bundle({
    stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
    outfile: join(workDir, "renderer.js"),
    bundle: true,
    platform: "browser",
    format: "esm",
    jsx: "automatic",
    define: {
      "process.env.NODE_ENV": '"production"',
      "process.env": '{"NODE_ENV":"production","DEV":false}',
      "import.meta.env": '{"DEV":false,"PROD":true,"MODE":"production"}',
    },
    plugins: [{
      name: "vite-url-import-stub",
      setup(build) { build.onResolve({ filter: /\?url$/ }, () => ({ path: workletStub })); },
    }],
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
    join(workDir, "index.html"),
    `<!doctype html><meta charset="utf-8">
     <style>
       html, body, #root { height: 100%; margin: 0; }
       body { background: var(--ds-bg-primary); color: var(--ds-text-primary); }
     </style>
     <div id="root"></div><script type="module" src="renderer.js"></script>`,
  );

  await writeFile(
    join(workDir, "main.cjs"),
    `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
const action = ${JSON.stringify(action)};
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1440, height: 900, useContentSize: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  let failure = null;
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    await win.webContents.executeJavaScript(
      "new Promise((resolve, reject) => { const deadline = Date.now() + 20000; const tick = () => { if (window.shot) return resolve(true); if (Date.now() > deadline) return reject(new Error('renderer never loaded')); setTimeout(tick, 50); }; tick(); })",
    );
    const result = await win.webContents.executeJavaScript("window.shot." + action + "()");
    if (!result || result.ok !== true) throw new Error("action " + action + " failed: " + JSON.stringify(result));
  } catch (error) {
    failure = error;
  }
  if (failure) { console.error("FAIL", failure && failure.stack ? failure.stack : failure); app.exit(1); return; }
  app.exit(0);
});
`,
  );

  const code = await spawnProcess(resolveElectronBinary(root).electronBinary, [join(workDir, "main.cjs")]);
  assert.equal(code, 0, `${action} failed in the renderer; see the output above`);
}

test(
  "completion: accepting finished work turns the card quieter instead of asking again",
  { skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false, timeout: 300_000 },
  async () => {
    await runAction("acceptClearsAttention");
  },
);