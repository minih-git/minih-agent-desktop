import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

/*
 * The six screens of the bot home slice, captured from the real stylesheet.
 *
 * Each picture is a surface a person reaches by clicking, so the fixture mounts
 * the production components with a scripted host at `window.minihAgent` — the
 * same seam the renderer uses in production. Dark and light at 1440 and 1024,
 * because the app ships both and every screen here is built from `--ds-*`
 * tokens; `finishAnimations()` runs first, since a route surface fades in over
 * ~200 ms and a mid-fade capture paints everything under a veil.
 *
 *   1. the sidebar's Bots group, empty and holding two bots;
 *   2. the create dialog;
 *   3. the Home Chat of a bot that has had its first run;
 *   4. its profile page;
 *   5. the memory tab with a row hovered, so 「忘掉」 is visible;
 *   6. an older bot's Home Chat, whose SOUL.md came from its duty.
 */

const root = repositoryRoot();
const { build: bundle } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const artifactRoot = join(root, ".artifacts", "bot-home");

const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@minih-agent/i18n";
import { IPC } from "@minih-agent/shared";
import { Sidebar } from "../../apps/desktop/src/components/Sidebar";
import { Composer } from "../../apps/desktop/src/components/Composer";
import { WorkPanel } from "../../apps/desktop/src/components/workpanel/WorkPanel";
import { BotHomeGroup } from "../../apps/desktop/src/features/bots/BotHomeGroup";
import { BotCreateDialog } from "../../apps/desktop/src/features/bots/BotCreateDialog";
import { BotProfilePage } from "../../apps/desktop/src/features/bots/BotProfilePage";
import { ConversationTopbar } from "../../apps/desktop/src/components/ConversationTopbar";
import { botHomeWorkPanelTab } from "../../apps/desktop/src/lib/work-panel-tabs";
import { EmployeeTitlebar } from "../../apps/desktop/src/features/bots/EmployeeTitlebar";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

await i18n.use(initReactI18next).init({ lng: "zh-CN", keySeparator: false,
  resources: { "zh-CN": { translation: flattenCatalog(catalogs["zh-CN"]) } },
  interpolation: { escapeValue: false } });

const fresh = {
  sessionId: "bot-reviewer", title: "代码审查 bot",
  profile: { name: "代码审查 bot", permissionMode: "accept-edits", mustAsk: [], observe: false },
  modelKey: "minih-router/gemini-3.8-flash",
  status: { state: "idle" },
  updatedAt: "2026-12-10T09:10:00.000Z", createdAt: "2026-12-10T09:00:00.000Z",
};
// An employee that existed before the home folder did: its SOUL.md is written
// from its duty, and it never greets.
const legacy = {
  sessionId: "bot-router", title: "Router 后端",
  profile: { name: "Router 后端", duty: "守住 Router 的网关与配额。", permissionMode: "ask", mustAsk: [], observe: false },
  modelKey: "minih-router/gemini-3.8-flash",
  status: { state: "idle" },
  updatedAt: "2026-12-09T18:00:00.000Z", createdAt: "2026-10-01T09:00:00.000Z",
};
const bots = [fresh, legacy];

const SOUL_FRESH = "把每天的代码审查做完，别让人等。\n\n## How I work\n\n先读改动，再读测试。\n\n## Never\n- Never merge a pull request unless asked.\n";
const SOUL_LEGACY = "守住 Router 的网关与配额。\n\n## How I work\n\n## Never\n- Never merge a pull request unless asked.\n";
const MEMORY = [
  "2026-12-09 这个仓库的 Rust 是 1.95，别再试着降级。",
  "2026-12-09 PR 的检查要先看 Windows 那条，它最慢。",
  "2026-12-10 记一次：「忘掉」会留一份快照，撤销能回来。",
].join("\n") + "\n";

const home = (soul, memory) => ({
  path: "/Users/someone/Library/Application Support/minih-agent-desktop/bots/bot-reviewer",
  soul, memory, soulHash: "soul-hash", memoryHash: "memory-hash",
  topics: [{ name: "release-train", lines: 4, modifiedAt: "2026-12-10T08:00:00.000Z" }],
});

const calls = [];
window.minihAgent = {
  platform: "darwin",
  on: () => () => undefined,
  async invoke(channel, input) {
    calls.push({ channel, input });
    if (channel === IPC.invoke.botList) {
      return { ok: true, data: { bots: window.__emptyRoster ? [] : bots } };
    }
    if (channel === IPC.invoke.taskList) return { ok: true, data: { tasks: [] } };
    if (channel === IPC.invoke.providersList) return { ok: true, data: { providers: [] } };
    // The dock's own furniture reads these on mount. A bot with no delegated
    // work and no background command is the ordinary case, and an unanswered
    // call would paint the roster's error row in every picture.
    if (channel === IPC.invoke.sessionDelegations) {
      return { ok: true, data: { sessionId: input?.sessionId ?? "", messages: [] } };
    }
    if (channel === IPC.invoke.backgroundTasksList) return { ok: true, data: { tasks: [] } };
    if (channel === IPC.invoke.botHomeCall) {
      const which = input?.botSessionId === legacy.sessionId ? SOUL_LEGACY : SOUL_FRESH;
      switch (input?.method) {
        case "botHome.read":
          return { ok: true, data: home(which, input.botSessionId === legacy.sessionId ? "" : MEMORY) };
        case "botHome.history.list":
          return { ok: true, data: { snapshots: input.botSessionId === legacy.sessionId ? [] : [
            { id: "snap-2", file: "MEMORY.md", at: "2026-12-10T09:05:00.000Z", bytes: 210 },
            { id: "snap-1", file: "MEMORY.md", at: "2026-12-10T09:00:00.000Z", bytes: 150 },
          ] } };
        case "botHome.ensure":
          return { ok: true, data: { path: "/bots", soul: which, memory: MEMORY } };
        default:
          return { ok: true, data: {} };
      }
    }
    return { ok: true, data: undefined };
  },
};

const frame = () => new Promise(requestAnimationFrame);
async function settle(count) { for (let n = 0; n < (count || 4); n += 1) await frame(); }
async function until(predicate, label) {
  for (let n = 0; n < 400; n += 1) {
    const value = predicate();
    if (value) return value;
    await frame();
  }
  throw new Error("timed out waiting for " + label + ": " + document.body.textContent
    + " | lastError=" + lastError);
}
function finishAnimations() {
  for (const animation of document.getAnimations()) {
    const timing = animation.effect && animation.effect.getTiming ? animation.effect.getTiming() : null;
    if (timing && timing.iterations === Infinity) continue;
    try { animation.finish(); } catch { /* idle or infinite */ }
  }
}
// A surface that throws while mounting paints nothing at all, so the reason is
// captured and repeated in the timeout message instead of a blank picture.
let lastError = null;
window.addEventListener("error", (event) => {
  lastError = String((event.error && (event.error.stack || event.error.message)) || event.message);
});
window.addEventListener("unhandledrejection", (event) => {
  lastError = String(event.reason && event.reason.message ? event.reason.message : event.reason);
});

let rootNode = null;
function mount(element) {
  const container = document.getElementById("root");
  if (rootNode) { flushSync(() => rootNode.unmount()); rootNode = null; }
  container.innerHTML = "";
  rootNode = createRoot(container);
  flushSync(() => rootNode.render(element));
}
// One dialog at a time: a previous scene may have mounted its own root outside
// the shell, and leaving it up would paint two dialogs in one picture.
let extraRoot = null;
function mountExtra(element) {
  if (extraRoot) {
    flushSync(() => extraRoot.unmount());
    extraRoot = null;
  }
  for (const node of document.querySelectorAll("[data-shot-extra]")) node.remove();
  if (!element) return;
  const host = document.createElement("div");
  host.setAttribute("data-shot-extra", "");
  document.body.appendChild(host);
  extraRoot = createRoot(host);
  flushSync(() => extraRoot.render(element));
}

// The store the shell normally boots with, then only the fields a picture needs
// moved: a scene must not invent a layout the product would not reach.
const baseState = useAppStore.getState();

function store(options) {
  const { sessionId, panel } = options || {};
  const tab = panel ? botHomeWorkPanelTab(sessionId) : null;
  useAppStore.setState({
    ...baseState,
    sessions: bots.map((bot) => ({ id: bot.sessionId, title: bot.title, role: "bot",
      projectPath: null, createdAt: bot.createdAt, updatedAt: bot.updatedAt })),
    activeSessionId: sessionId ?? null,
    page: "chat",
    botProfileSessionId: null,
    // Two projects and a handful of sessions, so the sidebar shows the shape it
    // has in use: Bots, then projects, then their threads.
    workspace: { path: "/repo/Minih-Agent-Desktop", name: "Minih-Agent-Desktop" },
    openProjects: [
      { path: "/repo/Minih-Agent-Desktop", name: "Minih-Agent-Desktop" },
      { path: "/repo/Minih-Router", name: "Minih-Router" },
    ],
    openProjectPaths: ["/repo/Minih-Agent-Desktop", "/repo/Minih-Router"],
    activeProjectPath: "/repo/Minih-Agent-Desktop",
    projectMeta: {},
    sessionMeta: {},
    providers: [{
      id: "minih-router", name: "Minih Router", enabled: true, hasSecret: true,
      models: [
        { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", thinkingLevels: [] },
        { id: "gemini-3.8-pro", label: "Gemini 3.8 Pro", thinkingLevels: [] },
      ],
    }],
    providerModels: { "minih-router": [
      { modelId: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash" },
      { modelId: "gemini-3.8-pro", displayName: "Gemini 3.8 Pro" },
    ] },
    loadProviderModels: async () => ({}),
    settings: { defaultProviderId: "minih-router", defaultModelId: "gemini-3.8-flash" },
    plugins: [],
    isRunning: false,
    messages: [],
    retainedSessionIds: sessionId ? [sessionId] : [],
    loadingSessionIds: [],
    selectingSessionId: null,
    sendPrompt: async () => true,
    selectSession: async () => undefined,
    setBotProfile: () => undefined,
    setPage: () => undefined,
    showToast: () => undefined,
    renameSession: async () => undefined,
    openWorkPanelTab: () => undefined,
    closeWorkPanelTab: () => undefined,
    activateWorkPanelTab: () => undefined,
    setWorkPanelWidth: () => undefined,
    // The dock is the person's; a picture that shows it has it open already.
    workPanelOpen: Boolean(tab),
    workPanelTabs: tab ? [tab] : [],
    activeWorkPanelTabId: tab ? tab.id : null,
    workPanelContexts: {},
    workPanelWidth: 320,
    workPanelMaximized: false,
  });
}

// The sidebar the shell mounts, with the store behind it: navigation rows, the
// Bots group and two projects' threads, which is the column's real shape.
const sidebar = () => React.createElement(Sidebar, {
  sidebarWidth: 260, widthMax: 460, sidebarToggleShortcut: "⌘B",
  onToggleSidebar: () => undefined, onWidthChange: () => undefined,
  onWidthCommit: () => undefined, onResizeCollapse: () => undefined,
});

// The dock as the shell mounts it: the real WorkPanel, reading the active tab
// from the store, so a bot's Home panel appears where the product puts it.
const panel = () => React.createElement(WorkPanel, {
  containerWidth: 1440, sidebarWidth: 260, sidebarCollapsed: false,
  onAutoCollapseSidebar: () => undefined,
});

// The conversation: the real header, a question and its answer, and the real
// composer the person types into.
const conversation = () => [
  React.createElement(ConversationTopbar, {
    sidebarCollapsed: false, workPanelOpen: true,
    onToggleSidebar: () => undefined, onNewTask: () => undefined,
    onOpenSearch: () => undefined,
  }),
  React.createElement("div", { className: "route-surface route-page shot-stack" },
    React.createElement("div", { className: "shot-turn" },
      React.createElement("p", { className: "shot-user" },
        "1.14.2 发完了。device-relay 那个测试又偶发超时，帮我盯一下，能修就修。"),
      React.createElement("p", { className: "shot-bot" },
        "派了一个 worker 去查：测试里固定睡 5 秒，CI 慢机上不够，改成等 relay 事件就好。"
        + "结果会记在这件事上，PR 的 CI 一结束我回来。")),
    React.createElement("div", { className: "shot-spacer" })),
  React.createElement(Composer, { variant: "docked" }),
];

const shell = () => React.createElement("div", { className: "app-shell" },
  sidebar(),
  React.createElement("section", { className: "main-pane" }, ...conversation()),
  ...(useAppStore.getState().workPanelOpen ? [panel()] : []));

// The shell with nothing said in it yet: the sidebar, and the pane that says
// what a bot is. Prototype screen 1 before anything is created.
const emptyShell = () => React.createElement("div", { className: "app-shell" },
  sidebar(),
  React.createElement("section", { className: "main-pane" },
    React.createElement("div", { className: "main-titlebar" }),
    React.createElement("div", { className: "route-surface route-page shot-stack" },
      React.createElement("p", { className: "shot-empty" }, i18n.t("bots.home.emptyMain")))));

async function scene(kind) {
  // Nothing from the previous picture may survive into this one: a dialog
  // mounted outside the shell would sit on top of a scene that never opened it.
  mountExtra(null);
  // One flag per scene: only the empty-roster picture asks for no bots.
  window.__emptyRoster = false;
  if (kind === "sidebar-empty") {
    // The Bots group on a fresh install: one row, and it is the way in. The
    // center pane says what a bot is, because no conversation exists yet.
    window.__emptyRoster = true;
    store();
    mount(emptyShell());
    await until(() => document.querySelector("[data-action='new-bot-first']"), "the empty row");
    return;
  }
  if (kind === "sidebar-bots") {
    // Two bots in the group, with the active one marked; the pane is still the
    // empty one because the picture is about the column, not about a chat.
    store({ sessionId: fresh.sessionId });
    mount(emptyShell());
    await until(() => document.querySelectorAll("[data-bot-home-row]").length === 2, "two rows");
    return;
  }
  if (kind === "create-dialog") {
    // Prototype screen 1: an empty roster, the center pane saying what a bot is,
    // and the dialog over it. No conversation, because nothing has been said yet.
    window.__emptyRoster = true;
    store();
    mount(emptyShell());
    await until(() => document.querySelector("[data-action='new-bot-first']"), "the empty row");
    mountExtra(React.createElement(BotCreateDialog, {
      onCancel: () => undefined, onCreated: () => undefined,
    }));
    await until(() => document.querySelector(".bot-home-dialog"), "the dialog");
    const name = document.querySelector("#bot-home-create-name");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    flushSync(() => {
      setter.call(name, "发布看护");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle(2);
    return;
  }
  if (kind === "home-chat" || kind === "legacy-chat") {
    const bot = kind === "home-chat" ? fresh : legacy;
    store({ sessionId: bot.sessionId, panel: true });
    mount(shell());
    await until(
      () => document.querySelector("[data-bot-home-topbar='" + bot.sessionId + "']"),
      "the Home Chat header",
    );
    await until(() => document.querySelector("[data-bot-home-panel]"), "the Home panel; tabs=" + JSON.stringify(useAppStore.getState().workPanelTabs) + "; active=" + useAppStore.getState().activeWorkPanelTabId + "; open=" + useAppStore.getState().workPanelOpen + "; dock=" + (document.querySelector(".work-panel") ? "yes" : "no"));
    return;
  }
  if (kind === "profile") {
    // The profile owns the center pane under its own titlebar, and the bot's
    // Home panel stays in the dock: that is the pair prototype screen 4 shows.
    store({ sessionId: fresh.sessionId, panel: true });
    mount(React.createElement("div", { className: "app-shell" },
      sidebar(),
      React.createElement("section", { className: "main-pane" },
        React.createElement(EmployeeTitlebar, {
          employee: fresh, sidebarCollapsed: false, workPanelOpen: true,
          sidebarToggleShortcut: "⌘B", onToggleSidebar: () => undefined,
          onNewTask: () => undefined,
        }),
        React.createElement("div", { className: "route-surface route-page shot-stack" },
          React.createElement(BotProfilePage, {
            bot: fresh, onDismissed: () => undefined,
          }))),
      panel()));
    await until(() => document.querySelector("[data-bot-profile='bot-reviewer']"), "the profile page");
    return;
  }
  if (kind === "memory-hover") {
    store({ sessionId: fresh.sessionId, panel: true });
    mount(shell());
    await until(() => document.querySelector("[data-bot-home-panel='bot-reviewer']"), "the panel");
    const tab = await until(
      () => [...document.querySelectorAll(".bot-home-panel-tab")]
        .find((node) => node.textContent.trim() === i18n.t("bots.home.panelTabMemory")),
      "the memory tab",
    );
    flushSync(() => tab.click());
    await until(
      () => document.querySelector(".bot-home-memory-line"),
      "a memory line; panel text = " +
        ((document.querySelector("[data-bot-home-panel]") || {}).textContent || "(no panel)"),
    );
    // The 忘掉 control is hover-only in the shipped stylesheet, and the capture
    // window is off screen, so the harness rule stands in for the shipped
    // :hover paint. Everything else in the picture is the product's own CSS.
    const row = document.querySelector(".bot-home-memory-line");
    row.parentElement.classList.add("shot-hover");
    window.__hover = "the memory row";
    await settle(2);
    return;
  }
  throw new Error("unknown scene " + kind);
}

window.shot = {
  async render(kind, theme) {
    // Each capture describes its own scene: a flag left over from the previous
    // one would make the main process check a control that scene never had.
    window.__hover = null;
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.platform = "darwin";
    try {
      await scene(kind);
      await settle(4);
      finishAnimations();
      await settle(2);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  },
  probe() {
    return {
      calls: calls.length,
      bots: document.querySelectorAll("[data-bot-home-row]").map
        ? document.querySelectorAll("[data-bot-home-row]").length
        : 0,
    };
  },
};
`;

async function compileStylesheet(workDir) {
  const { build: viteBuild } = await import("vite");
  const { default: tailwindcss } = await import("@tailwindcss/vite");
  const appDir = join(root, "apps/desktop");
  const entry = join(workDir, "style-entry.js");
  const outDir = join(workDir, "styles");
  await writeFile(entry, `import ${JSON.stringify(join(appDir, "src/styles/globals.css"))};\n`);
  await viteBuild({
    configFile: false,
    root: appDir,
    logLevel: "error",
    plugins: [tailwindcss()],
    build: {
      outDir,
      emptyOutDir: true,
      cssCodeSplit: false,
      rollupOptions: {
        input: entry,
        output: { entryFileNames: "style-entry.js", assetFileNames: "styles[extname]" },
      },
    },
  });
  const { readdir } = await import("node:fs/promises");
  const files = await readdir(outDir);
  const stylesheet = files.find((name) => name.endsWith(".css"));
  assert.ok(stylesheet, "the stylesheet did not compile");
  return join(outDir, stylesheet);
}

const harnessCss = `
  html, body, #root { height: 100%; margin: 0; }
  body { background: var(--ds-bg-primary); color: var(--ds-text-primary); }
  #root { height: 100%; }
  /* The shipped .conversation-topbar is an absolutely positioned band over the
     content, which is what keeps the transcript scrolling under it. The captured
     scene has no scrolling transcript, so its content starts below the band. */
  .shot-stack { display: flex; flex-direction: column; gap: 12px;
    padding: calc(var(--ds-toolbar-height) + 12px) 24px 12px; }
  .shot-turn { display: flex; flex-direction: column; gap: 10px; }
  .shot-user { align-self: flex-end; max-width: 72%; margin: 0; padding: 8px 12px;
    border-radius: var(--radius-md); background: var(--ds-bg-secondary); color: var(--ds-text-primary); }
  .shot-bot { max-width: 92%; margin: 0; color: var(--ds-text-secondary); }
  .shot-spacer { flex: 1 1 auto; min-height: 0; }
  /* The window is captured off screen, so no pointer can hover it: the one
     hover-only control the pictures are about is painted by the harness the way
     the shipped rule paints it (bot-home.css: .bot-home-memory-line:hover …).
     Everything else in the picture is the product's own stylesheet. */
  .shot-hover .bot-home-memory-forget { opacity: 1; }
`;

const scenes = [
  "sidebar-empty",
  "sidebar-bots",
  "create-dialog",
  "home-chat",
  "profile",
  "memory-hover",
  "legacy-chat",
];

test(
  "bot home: the six prototype screens plus the legacy bot, dark and light, at 1440 and 1024",
  { skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false, timeout: 300_000 },
  async () => {
    await mkdir(artifactRoot, { recursive: true });
    const workDir = await mkdtemp(join(tmpdir(), "pi-bot-home-shot-"));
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
      // The surfaces below pull in the brand mark and the KaTeX stylesheet the
      // transcript renderer uses; a screenshot needs their bytes, not a URL.
      loader: { ".png": "dataurl", ".woff": "dataurl", ".woff2": "dataurl", ".ttf": "dataurl" },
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
    const stylesheet = await compileStylesheet(workDir);
    await writeFile(
      join(workDir, "index.html"),
      `<!doctype html><meta charset="utf-8"><style>${harnessCss}</style>
       <link rel="stylesheet" href="${stylesheet}">
       <div id="root"></div><script type="module" src="renderer.js"></script>`,
    );

    const plan = [];
    for (const theme of ["dark", "light"]) {
      for (const width of [1440, 1024]) {
        for (const scene of scenes) plan.push({ theme, width, scene });
      }
    }

    const mainSource = [
      'const { app, BrowserWindow, webContents } = require("electron");',
      'const path = require("node:path");',
      'app.setPath("userData", path.join(__dirname, "profile"));',
      "const plan = " + JSON.stringify(plan) + ";",
      "const outDir = " + JSON.stringify(artifactRoot) + ";",
      "app.whenReady().then(async () => {",
      '  const win = new BrowserWindow({ show: false, width: 1440, height: 900, useContentSize: true,',
      "    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });",
      "  let failure = null;",
      "  try {",
      '    await win.loadFile(path.join(__dirname, "index.html"));',
      "    win.setContentSize(1440, 900);",
      "    await win.webContents.executeJavaScript(",
      '      "new Promise((resolve, reject) => { const deadline = Date.now() + 20000; const tick = () => { if (window.shot) return resolve(true); if (Date.now() > deadline) return reject(new Error(\'renderer never loaded\')); setTimeout(tick, 50); }; tick(); })",',
      "    );",
      "    for (const entry of plan) {",
      "      win.setContentSize(entry.width, 900);",
      '      const rendered = await win.webContents.executeJavaScript("window.shot.render(" + JSON.stringify(entry.scene) + "," + JSON.stringify(entry.theme) + ")");',
      '      if (!rendered || rendered.ok !== true) throw new Error("scene " + entry.scene + " did not render: " + JSON.stringify(rendered));',
      '      const hovered = await win.webContents.executeJavaScript("window.__hover || null");',
      "      if (hovered) {",
      "        // The window is captured off screen, so no pointer can hover it; the",
      "        // harness rule in the page stands in for the shipped :hover paint, and",
      "        // this checks the control that picture is about is really on screen.",
      "        const forget = await win.webContents.executeJavaScript(",
      '          "(() => { const node = document.querySelector(\'.bot-home-memory-forget\'); if (!node) return null; const box = node.getBoundingClientRect(); return { text: node.textContent.trim(), width: Math.round(box.width), opacity: getComputedStyle(node).opacity }; })()",',
      "        );",
      "        if (!forget || !forget.text || forget.width < 8 || Number(forget.opacity) < 0.9) {",
      '          throw new Error("the memory row\'s forget control is not on screen: " + JSON.stringify(forget));',
      "        }",
      "      }",
      "      await new Promise((resolve) => setTimeout(resolve, 150));",
      "      const image = await win.webContents.capturePage();",
      '      require("node:fs").writeFileSync(path.join(outDir, entry.scene + "-" + entry.theme + "-" + entry.width + ".png"), image.toPNG());',
      "    }",
      "  } catch (error) {",
      "    failure = error;",
      "  }",
      '  if (failure) { console.error("FAIL", failure && failure.stack ? failure.stack : failure); app.exit(1); return; }',
      "  app.exit(0);",
      "});",
      "",
    ].join("\n");

    await writeFile(join(workDir, "main.cjs"), mainSource);

    const { spawn } = createRequire(import.meta.url)("node:child_process");
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(workDir, "main.cjs")], {
      stdio: ["ignore", "inherit", "inherit"],
      env: process.env,
    });
    const code = await new Promise((resolve) => child.on("exit", (value) => resolve(value ?? 1)));
    assert.equal(code, 0, "the bot home screenshot run failed; see stderr above");
    for (const entry of plan) {
      const file = join(artifactRoot, `${entry.scene}-${entry.theme}-${entry.width}.png`);
      assert.ok(readFileSync(file).length > 1000, `${entry.scene} ${entry.theme} ${entry.width} was not captured`);
    }
  },
);
