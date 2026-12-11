import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

/*
 * Wait + wake-up surfaces of slice 3, operated in a real renderer (brief §6).
 *
 * Four things this file proves, each by clicking the product's own component:
 *
 *   1. 「自动运行」 draws one row per armed wait, refuses to cancel without the
 *      confirm, refreshes on `botWaitsChanged`, and unsubscribes when the panel
 *      closes;
 *   2. an item's detail shows the waits hanging on it, and says the three quiet
 *      days in words rather than as an event name;
 *   3. a wake-up card's title line carries the moment and the reason, and both
 *      sections are drawn with the raw text still folded away;
 *   4. a `[[QUIET]]` answer is one grey line of the app's own text.
 *
 * The card's message is not hand-written here: it comes from `composeWake`, the
 * composer Main actually sends, so the assertions are about the product rather
 * than about a string this file invented.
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
import { BotHomePanel } from "../../apps/desktop/src/features/bots/BotHomePanel";
import { BotWakeCard } from "../../apps/desktop/src/features/bots/BotWakeCard";
import { TranscriptProse } from "../../apps/desktop/src/features/chat/transcript/TranscriptProse";
import { composeWake } from "../../apps/desktop/electron/main/runtime/bot-wake";

await i18n.use(initReactI18next).init({ lng: "zh-CN", keySeparator: false,
  resources: { "zh-CN": { translation: flattenCatalog(catalogs["zh-CN"]) } },
  interpolation: { escapeValue: false } });

const t = (key) => i18n.t(key);

// ---- the host -------------------------------------------------------------
const BOT = "bot-reviewer";
const NOW = Date.parse("2026-12-12T09:00:00.000Z");
const DEADLINE = Date.parse("2026-12-12T16:30:00.000Z");
const clock = (at) => new Date(at).toLocaleTimeString("zh-CN",
  { hour: "2-digit", minute: "2-digit", hour12: false });
const stamp = (at) => new Date(at).toLocaleString("zh-CN",
  { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });

const armed = {
  id: "w-deadline", botSessionId: BOT, itemNumber: 2, title: "PR #336 的 CI 结束，或最迟 16:30",
  prompt: "读 CI 结果，绿的合并", byAt: DEADLINE, expiresAt: DEADLINE, status: "armed",
  createdAt: NOW,
};
const staged = {
  id: "w-item", botSessionId: BOT, itemNumber: 2, title: "等 worker 进入待验收",
  prompt: "看一眼验收结论",
  onJson: JSON.stringify({ taskStage: { taskId: "task-1", stages: ["person/accept"] } }),
  expiresAt: NOW + 7 * 86400000, status: "armed", createdAt: NOW,
};
const fired = {
  id: "w-fired", botSessionId: BOT, title: "等 registry 同步",
  prompt: "确认镜像已推", expiresAt: NOW + 7 * 86400000, status: "fired",
  firedReasonJson: JSON.stringify({ kind: "deadline", at: NOW - 3600000 }),
  createdAt: NOW - 86400000, firedAt: NOW - 3600000,
};
let waits = [armed, staged, fired];

const ledger = [
  { id: "item-2", botSessionId: BOT, number: 2, title: "把偶发超时的测试改成等事件",
    status: "waiting", version: 2, createdAt: NOW, updatedAt: NOW, lastActivityAt: NOW,
    links: [], questions: [] },
];
const detail = (number) => ({
  item: ledger.find((row) => row.number === number),
  links: [],
  timeline: [
    { id: 1, kind: "created", actor: "bot", data: { title: "把偶发超时的测试改成等事件" },
      createdAt: NOW - 5 * 86400000 },
    { id: 2, kind: "check_back", actor: "host",
      data: { number, title: "把偶发超时的测试改成等事件", lastActivityAt: NOW - 4 * 86400000 },
      createdAt: NOW },
  ],
  questions: [],
  answered: [],
  liveTasks: [],
});

const CALLS = { cancel: [], list: 0 };
const listeners = new Map();
function emit(channel, payload) {
  for (const listener of [...(listeners.get(channel) ?? [])]) listener(payload);
}

window.minihAgent = {
  invoke: async (channel, input) => {
    if (channel === IPC.invoke.botHomeCall) {
      return { ok: true, data: { path: "/bots/" + BOT, soul: "看住每一次发布。", memory: "",
        soulHash: "s", memoryHash: "m", topics: [] } };
    }
    if (channel === IPC.invoke.botHomeHistoryList) return { ok: true, data: { snapshots: [] } };
    if (channel === IPC.invoke.botItemsCall) {
      const method = input?.method;
      const params = input?.params ?? {};
      if (method === "botWaits.list") {
        CALLS.list += 1;
        return { ok: true, data: { waits: waits.map((wait) => ({ ...wait })) } };
      }
      if (method === "botWaits.cancel") {
        CALLS.cancel.push(params.id);
        const before = waits.length;
        waits = waits.map((wait) => (wait.id === params.id
          ? { ...wait, status: "cancelled", cancelledAt: NOW }
          : wait));
        if (waits.length !== before) throw new Error("the host lost a wait while cancelling");
        setTimeout(() => emit(IPC.event.botWaitsChanged, { botSessionId: BOT }), 0);
        return { ok: true, data: { cancelled: true } };
      }
      if (method === "botItems.list") return { ok: true, data: { items: ledger } };
      if (method === "botItems.needsYou") return { ok: true, data: { count: 0, bots: [] } };
      if (method === "botItems.get") return { ok: true, data: detail(params.number) };
      return { ok: true, data: {} };
    }
    return { ok: true, data: {} };
  },
  on: (channel, listener) => {
    const set = listeners.get(channel) ?? new Set();
    set.add(listener);
    listeners.set(channel, set);
    // The preload's own contract: the returned function removes this listener
    // and nothing else.
    return () => { set.delete(listener); };
  },
};

// ---- the page -------------------------------------------------------------
const frame = () => new Promise(requestAnimationFrame);
async function settle(count) { for (let n = 0; n < (count || 4); n += 1) await frame(); }
function check(value, message) { if (!value) throw new Error(message); }
let lastError = null;
window.addEventListener("error", (event) => {
  lastError = String((event.error && (event.error.stack || event.error.message)) || event.message);
});
window.addEventListener("unhandledrejection", (event) => {
  lastError = String(event.reason && event.reason.message ? event.reason.message : event.reason);
});
async function until(predicate, label) {
  for (let n = 0; n < 400; n += 1) {
    const value = predicate();
    if (value) return value;
    await frame();
  }
  throw new Error("timed out waiting for " + label + ": " + document.body.textContent
    + " | lastError=" + lastError);
}

let mounted = null;
function mount(element) {
  if (mounted) { flushSync(() => mounted.unmount()); mounted = null; }
  const host = document.getElementById("root");
  host.innerHTML = "";
  mounted = createRoot(host);
  flushSync(() => mounted.render(element));
}
function unmount() {
  if (!mounted) return;
  flushSync(() => mounted.unmount());
  mounted = null;
}
const panel = () => React.createElement(BotHomePanel, { botSessionId: BOT });

// ---- the scenes -----------------------------------------------------------
async function autoRun() {
  mount(panel());
  const group = await until(() => document.querySelector("[data-bot-autorun]"),
    "the automatic-run group");
  check(group.querySelector(".bot-home-panel-group").textContent.includes(t("bots.items.autoRunTitle")),
    "the group is not called 自动运行: " + group.textContent);
  // One row per armed wait, and none for the fired one: 2 armed, 1 ended.
  const rows = [...group.querySelectorAll(".bot-autorun-row")];
  check(rows.length === 2, "armed rows drawn: " + rows.length);
  const deadline = group.querySelector("[data-bot-autorun-wait='w-deadline']");
  check(deadline, "the deadline wait has no row");
  check(deadline.textContent.includes("16:30") || deadline.textContent.includes(stamp(DEADLINE)),
    "the deadline row does not say when: " + deadline.textContent);
  check(deadline.textContent.includes("挂在 #2 把偶发超时的测试改成等事件"),
    "the deadline row does not say which item: " + deadline.textContent);
  const stagedRow = group.querySelector("[data-bot-autorun-wait='w-item']");
  check(stagedRow.textContent.includes("任务进入待验收"),
    "the event wait does not say its trigger: " + stagedRow.textContent);

  // Ended waits are folded: the disclosure exists, closed, and its rows are not
  // drawn until it is opened.
  const toggle = group.querySelector(".bot-autorun-ended-toggle");
  check(toggle, "there is no disclosure for the ended waits");
  check(toggle.getAttribute("aria-expanded") === "false", "the ended waits start expanded");
  check(!group.querySelector("[data-bot-autorun-result]"), "an ended wait is drawn while folded");
  flushSync(() => toggle.click());
  const ended = await until(() => group.querySelector("[data-bot-autorun-result='fired']"),
    "the fired wait's row");
  check(ended.textContent.includes(t("bots.items.autoRunFired")),
    "the ended wait does not say how it ended: " + ended.textContent);

  // Cancelling asks first: one click opens the confirm and calls nothing.
  flushSync(() => deadline.querySelector(".bot-autorun-cancel").click());
  await until(() => deadline.querySelector(".bot-item-detail-confirm"), "the cancel confirm");
  await settle(4);
  check(CALLS.cancel.length === 0, "a wait was cancelled without the confirm");

  // The confirm's own button is the write. The cancelled wait leaves the armed
  // rows and reappears under the ended ones, because that is what the host now
  // says about it.
  flushSync(() => deadline.querySelector(".bot-item-detail-danger").click());
  await until(() => group.querySelector("[data-bot-autorun-result='cancelled']"),
    "the cancelled wait to move to the ended rows");
  check(CALLS.cancel.join() === "w-deadline", "cancel called with " + CALLS.cancel.join());
  const stillArmed = [...group.querySelectorAll(".bot-autorun-row")]
    .filter((row) => !row.classList.contains("bot-autorun-row-ended"));
  check(stillArmed.length === 1, "armed rows after one cancel: " + stillArmed.length);

  // A wait the bot arms while the panel is open arrives on the event.
  waits = [...waits, { id: "w-new", botSessionId: BOT, title: "等 1.14.3 的流水线",
    prompt: "看结果", byAt: DEADLINE + 86400000, expiresAt: DEADLINE + 86400000,
    status: "armed", createdAt: NOW }];
  emit(IPC.event.botWaitsChanged, { botSessionId: BOT });
  await until(() => document.querySelector("[data-bot-autorun-wait='w-new']"),
    "the wait armed after mount");

  // And a closed panel stops listening: the subscription is unmounted with it.
  const reads = CALLS.list;
  unmount();
  waits = [...waits, { id: "w-late", botSessionId: BOT, title: "late", prompt: "p",
    byAt: DEADLINE, expiresAt: DEADLINE, status: "armed", createdAt: NOW }];
  emit(IPC.event.botWaitsChanged, { botSessionId: BOT });
  await settle(8);
  check(CALLS.list === reads, "the panel re-read after unmount: " + CALLS.list + " > " + reads);
}

async function itemDetail() {
  mount(panel());
  const row = await until(() => document.querySelector("[data-bot-item-number='2']"),
    "the item's row");
  flushSync(() => row.click());
  const page = await until(() => document.querySelector("[data-bot-item-detail='2']"),
    "the item's detail page");
  const waitRow = await until(() => page.querySelector("[data-bot-item-wait='w-item']"),
    "the wait hanging on the item");
  check(waitRow.textContent.includes("等 worker 进入待验收"),
    "the wait row lost its title: " + waitRow.textContent);
  check(waitRow.textContent.includes("任务进入待验收"),
    "the wait row does not say its trigger: " + waitRow.textContent);
  const checkBack = await until(() => page.querySelector("[data-bot-item-event-kind='check_back']"),
    "the three-quiet-days row");
  check(checkBack.textContent.includes(t("bots.items.timelineCheckBack")),
    "the check_back row says " + JSON.stringify(checkBack.textContent));
  check(!checkBack.textContent.includes("check_back"),
    "the timeline shows the host's event name: " + checkBack.textContent);
}

async function wakeCard() {
  const message = composeWake(
    BOT,
    [{ botSessionId: BOT, eventIds: [7], lines: [{ number: 3,
      title: "把偶发超时的测试改成等事件", kind: "task_stage", actor: "host",
      stage: "failed", worker: "把偶发超时的测试改成等事件" }] }],
    [{ botSessionId: BOT, waitIds: ["w-1"], waits: [{ id: "w-1", title: "PR #336 CI",
      prompt: "绿的合并，红的报告", firedReasonJson: JSON.stringify({ kind: "deadline", at: DEADLINE }) }] }],
  );
  check(message, "composeWake produced no message for one item change and one fired wait");
  mount(React.createElement(BotWakeCard, { text: message.text }));
  const card = await until(() => document.querySelector("[data-bot-wake]"), "the wake card");
  const title = card.querySelector(".bot-wake-title").textContent;
  check(title.includes(clock(DEADLINE)), "the title line has no time: " + title);
  check(title.includes(t("bots.items.wakeReasonDeadline")), "the title line has no reason: " + title);
  const headings = [...card.querySelectorAll(".bot-wake-section-title")]
    .map((node) => node.textContent);
  check(headings.length === 2, "the card drew " + headings.length + " sections");
  check(headings[0] === t("bots.items.wakeItemsHeading"), "first section: " + headings[0]);
  check(headings[1] === t("bots.items.wakeWaitsHeading"), "second section: " + headings[1]);
  const toggle = card.querySelector(".bot-wake-toggle");
  check(toggle.getAttribute("aria-expanded") === "false", "the raw text starts expanded");
  check(!card.querySelector(".bot-wake-raw"), "the raw text is drawn before it is opened");
}

async function quietLine() {
  mount(React.createElement(TranscriptProse, { streaming: false, source: "[[QUIET]]" }));
  const line = await until(() => document.querySelector("[data-transcript-quiet='true']"),
    "the quiet line");
  check(!line.textContent.includes("[[QUIET]]"),
    "the marker is drawn raw: " + line.textContent);
  check(line.textContent.trim() === t("bots.items.quiet"),
    "the quiet line says " + JSON.stringify(line.textContent));
}

const scenes = { autoRun, itemDetail, wakeCard, quietLine };

window.ui = {
  async run(name) {
    document.documentElement.dataset.theme = "light";
    try {
      const scene = scenes[name];
      if (!scene) throw new Error("unknown scene " + name);
      await scene();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  },
};
`;

test(
  "waits are armed, cancelled and drawn on the surfaces that own them",
  { skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false, timeout: 240_000 },
  async () => {
    const workDir = await mkdtemp(join(tmpdir(), "pi-bot-waits-ui-"));
    const workletStub = join(workDir, "pcm-worklet-stub.js");
    await writeFile(workletStub, 'export default "";\n');
    await bundle({
      stdin: { contents: fixture, resolveDir: join(root, "scripts", "e2e"), loader: "tsx" },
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
    await writeFile(
      join(workDir, "index.html"),
      `<!doctype html><meta charset="utf-8"><div id="root"></div>
       <script type="module" src="renderer.js"></script>`,
    );

    const plan = ["autoRun", "itemDetail", "wakeCard", "quietLine"];
    const mainSource = [
      'const { app, BrowserWindow } = require("electron");',
      'const path = require("node:path");',
      'app.setPath("userData", path.join(__dirname, "profile"));',
      "const plan = " + JSON.stringify(plan) + ";",
      "app.whenReady().then(async () => {",
      "  const win = new BrowserWindow({ show: false, width: 1440, height: 900, useContentSize: true,",
      "    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });",
      "  let failure = null;",
      "  const results = [];",
      "  try {",
      '    await win.loadFile(path.join(__dirname, "index.html"));',
      '    await win.webContents.executeJavaScript(',
      `      "new Promise((resolve, reject) => { const deadline = Date.now() + 20000; const tick = () => { if (window.ui) return resolve(true); if (Date.now() > deadline) return reject(new Error('renderer never loaded')); setTimeout(tick, 50); }; tick(); })",`,
      "    );",
      "    for (const scene of plan) {",
      '      const result = await win.webContents.executeJavaScript("window.ui.run(" + JSON.stringify(scene) + ")");',
      "      results.push({ scene, result });",
      "      if (!result || result.ok !== true) throw new Error(scene + \" failed: \" + JSON.stringify(result));",
      "    }",
      "  } catch (error) {",
      "    failure = error;",
      "  }",
      '  console.log("SCENES " + JSON.stringify(results));',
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
    await rm(workDir, { recursive: true, force: true });
    assert.equal(code, 0, "the wait surfaces run failed; see stderr above");
  },
);