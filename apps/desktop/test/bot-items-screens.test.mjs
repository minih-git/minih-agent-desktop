import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

/*
 * The six ledger screens, captured from the real stylesheet (ADR
 * bot-home-items-waits §5, prototype screen 2's right column and screen 3).
 *
 * Each picture is a surface a person reaches by clicking, so the fixture mounts
 * the production shell — sidebar with its navigation and Bots group, the Home
 * Chat, the composer, and the work panel — with a scripted host at
 * `window.minihAgent`, the same seam the preload exposes. Dark and light at 1440
 * and 1024, because the app ships both and every surface here is drawn from
 * `--ds-*` tokens; `finishAnimations()` runs first, since a route surface fades
 * in over ~200 ms and a mid-fade capture paints everything under a veil.
 *
 *   1. the Home tab with all five groups, and a row in each;
 *   2. the same tab with a question card: options, the recommended one marked,
 *      and the free-text field;
 *   3. the card after the answer: greyed out with what was chosen, and both
 *      badges gone;
 *   4. an item's detail page: worker, pull request, the timeline's four actors
 *      and the close guard;
 *   5. the Home Chat holding one item message and the bot's reply about it;
 *   6. a `[[QUIET]]` answer, which is one grey line rather than a message.
 */

const root = repositoryRoot();
const { build: bundle } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const artifactRoot = join(root, ".artifacts", "bot-items");
// The wait surfaces are slice 3's own pictures, so they land in their own folder.
const waitArtifactRoot = join(root, ".artifacts", "bot-waits");
// The wake-up the picture shows, recorded from its two producers
// (`crates/host-core/fixtures/bot-wake.fixture.json`): the host writes the item
// lines and the fired wait, Main's `composeWake` writes the message. Re-record
// with the two commands the fixture's `_why` names.
const wake = JSON.parse(readFileSync(
  join(root, "crates/host-core/fixtures/bot-wake.fixture.json"), "utf8"));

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
import { ConversationTopbar } from "../../apps/desktop/src/components/ConversationTopbar";
import { MessageRow } from "../../apps/desktop/src/features/chat/transcript/MessageRow";
import { SlotSessionProvider } from "../../apps/desktop/src/plugins/renderer-slots/use-slots";
import { TranscriptProse } from "../../apps/desktop/src/features/chat/transcript/TranscriptProse";
import { botHomeWorkPanelTab } from "../../apps/desktop/src/lib/work-panel-tabs";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

await i18n.use(initReactI18next).init({ lng: "zh-CN", keySeparator: false,
  resources: { "zh-CN": { translation: flattenCatalog(catalogs["zh-CN"]) } },
  interpolation: { escapeValue: false } });

// ---- the host -------------------------------------------------------------
const listeners = new Map();
const BOT = "bot-reviewer";
const NOW = "2026-12-11T09:00:00.000Z";
const EARLIER = "2026-12-10T18:20:00.000Z";
const EARLIEST = "2026-12-09T11:05:00.000Z";
// The wake-up, exactly as its producers wrote it. It is injected at bundle time
// from the recorded fixture (the wake read above), so nothing in this file
// rewords a message the product sends.
const WAKE = __BOT_WAKE__;
function item(number, title, status, extra) {
  return { id: "item-" + number, botSessionId: BOT, number, title, status, version: 2,
    createdAt: EARLIEST, updatedAt: NOW, lastActivityAt: NOW, ...extra };
}

const ledger = [
  item(1, "把 device-relay 的偶发超时修掉", "needs_you", {
    description: "1.14.2 之后每个工作日都偶发一次，日志里是 relay 等到 5 秒超时。",
    doneMeans: "CI 连绿三天，PR 合并",
    originSessionId: "worker-1",
  }),
  item(2, "把偶发超时的测试改成等事件", "working", { doneMeans: "PR 合并" }),
  item(3, "等 v1.14.3 的镜像发布", "waiting", { waitingNote: "等 registry 同步，通常 20 分钟" }),
  item(4, "给 device-relay 补一条 relay 事件的回归测试", "planned", {}),
  item(5, "把 1.14.2 的发布说明补上", "done", { closedAt: EARLIER, closeNote: "PR #408 已合并" }),
  item(6, "换掉 Flaky 的 e2e 固定 sleep", "canceled", { closedAt: EARLIER, closeNote: "已由 #2 覆盖" }),
];

const question = { id: "q-1", itemNumber: 1, ask: "这个超时按哪种方式修？",
  options: ["等 relay 事件", "把超时加到 30 秒"], recommended: 0, openedAt: NOW,
  answeredAt: null, answer: null, superseded: false };

const links = [
  { itemNumber: 2, kind: "task", reference: "task-1", taskTitle: "把偶发超时的测试改成等事件",
    taskSessionId: "task-session-1", taskStage: "person/accept", addedAt: EARLIER },
  { itemNumber: 2, kind: "pr", reference: "https://github.com/minih-git/device-relay/pull/412", addedAt: NOW },
];

// The actors here are the ones the host actually writes, not what reads nicely:
// a stage change and a link are the host's acts (\`Actor::Host\` in
// \`bot_items::hooks::on_task_stage\` and \`start_worker\`), a comment by the bot is
// the bot's, and the person's own words are the person's. A fixture that got one
// of these wrong would make the picture agree with the wrong thing.
const timeline = [
  { itemNumber: 2, id: 1, kind: "created", actor: "bot",
    data: { title: "把偶发超时的测试改成等事件" }, createdAt: EARLIEST },
  { itemNumber: 2, id: 2, kind: "comment", actor: "bot",
    data: { text: "根因是测试里固定睡 5 秒；慢机上不够，改成等 relay 事件。" }, createdAt: EARLIER },
  { itemNumber: 2, id: 3, kind: "link", actor: "host",
    data: { kind: "task", reference: "task-1", taskTitle: "把偶发超时的测试改成等事件" },
    createdAt: EARLIER },
  { itemNumber: 2, id: 4, kind: "task_stage", actor: "host",
    data: { stage: "person/accept", taskTitle: "把偶发超时的测试改成等事件" }, createdAt: NOW },
  { itemNumber: 2, id: 5, kind: "link", actor: "bot",
    data: { kind: "pr", reference: "https://github.com/minih-git/device-relay/pull/412" },
    createdAt: NOW },
  { itemNumber: 2, id: 6, kind: "comment", actor: "person",
    data: { text: "PR 挂了就行，我等 CI。" }, createdAt: NOW },
];

const tasks = [{ id: "task-1", employeeSessionId: BOT, sessionId: "task-session-1",
  title: "把偶发超时的测试改成等事件", origin: "direct", stage: "person/accept",
  createdAt: EARLIER, shortId: "task-1" }];

// The waits the 自动运行 group draws: two armed promises and two that ended, so
// the picture shows both what is coming and what came of the last ones.
const WAITS = [
  { id: "w-ci", botSessionId: BOT, itemNumber: 2, title: "PR #412 的 CI 结束",
    prompt: "绿的合并，红的把失败贴回来", byAt: Date.parse("2026-12-12T16:30:00.000Z"),
    expiresAt: Date.parse("2026-12-12T16:30:00.000Z"), status: "armed", createdAt: NOW },
  { id: "w-stage", botSessionId: BOT, itemNumber: 1, title: "worker 进入待验收",
    prompt: "看一眼验收结论再关", onJson: JSON.stringify({ taskStage: { taskId: "task-relay", stages: ["person/accept"] } }),
    expiresAt: NOW + 7 * 86400000, status: "armed", createdAt: NOW },
  { id: "w-done", botSessionId: BOT, title: "等 registry 同步", prompt: "确认镜像已推",
    firedReasonJson: JSON.stringify({ kind: "deadline", at: NOW - 3600000 }),
    expiresAt: NOW, status: "fired", createdAt: NOW - 86400000, firedAt: NOW - 3600000 },
  { id: "w-dropped", botSessionId: BOT, title: "等评审回话", prompt: "评审不回就别等",
    expiresAt: NOW + 86400000, status: "cancelled", createdAt: NOW - 86400000, cancelledAt: NOW - 7200000 },
];
const STATE = { asked: true, answered: null };
function emit(channel, payload) {
  for (const listener of listeners.get(channel) ?? []) listener(payload);
}
const itemOf = (number) => ledger.find((row) => row.number === number);
const summaryOf = (row) => ({
  ...row,
  links: links.filter((link) => link.itemNumber === row.number).map(({ itemNumber, ...rest }) => rest),
  questions: STATE.asked && row.number === 1 && !STATE.answered ? [{ ...question }] : [],
});

window.minihAgent = {
  platform: "darwin",
  on(channel, listener) {
    const bucket = listeners.get(channel) ?? new Set();
    listeners.set(channel, bucket);
    bucket.add(listener);
    return () => bucket.delete(listener);
  },
  async invoke(channel, input) {
    if (channel === IPC.invoke.botList) {
      return { ok: true, data: { bots: [{
        sessionId: BOT, title: "发布看护", status: { state: "idle" },
        profile: { name: "发布看护", permissionMode: "accept-edits", mustAsk: [], observe: false },
        modelKey: "minih-router/gemini-3.8-flash", createdAt: NOW, updatedAt: NOW,
      }, {
        sessionId: "bot-router", title: "Router 后端", status: { state: "idle" },
        profile: { name: "Router 后端", permissionMode: "ask", mustAsk: [], observe: false },
        modelKey: "minih-router/gemini-3.8-flash", createdAt: NOW, updatedAt: NOW,
      }] } };
    }
    if (channel === IPC.invoke.taskList) return { ok: true, data: { tasks } };
    if (channel === IPC.invoke.notificationList) {
      const rows = STATE.asked && !STATE.answered
        ? [{ id: "n-1", kind: "prompt.ask", sessionId: BOT, sessionTitle: "发布看护",
            requestId: "item-question:q-1", createdAt: NOW, readAt: null }]
        : [];
      return { ok: true, data: { notifications: rows, unreadCount: rows.length } };
    }
    if (channel === IPC.invoke.providersMinihRouterAccount) {
      return { ok: true, data: { keyName: "Desktop", maskedKey: "sk-…xxxx", status: "active",
        expiresAtMs: null, expired: false, priceMultiplier: "1", rpmLimit: 60, allowed: true,
        nextAvailableAtMs: null, quotas: [], usage: { days: 30, requestCount: 0, totalTokens: 0, costUsd: "0" },
        observedAtMs: 1765000000000 } };
    }
    if (channel === IPC.invoke.updatesGetState) {
      return { ok: true, data: { status: "idle", currentVersion: "0.21.0" } };
    }
    if (channel === IPC.invoke.sessionDelegations) return { ok: true, data: { sessionId: BOT, messages: [] } };
    if (channel === IPC.invoke.backgroundTasksList) return { ok: true, data: { tasks: [] } };
    if (channel === IPC.invoke.botHomeCall) {
      return { ok: true, data: { path: "/bots/" + BOT,
        soul: "看住每一次发布。\n\n## How I work\n\n## Never\n- Never merge a pull request unless asked.\n",
        memory: "", soulHash: "s", memoryHash: "m", topics: [] } };
    }
    if (channel === IPC.invoke.botHomeHistoryList) return { ok: true, data: { snapshots: [] } };
    if (channel === IPC.invoke.botItemsCall) {
      if (input?.method === "botWaits.list") {
        return { ok: true, data: { waits: WAITS.map((wait) => ({ ...wait })) } };
      }

      const params = input?.params ?? {};
      switch (input?.method) {
        case "botItems.list":
          return { ok: true, data: { items: ledger.map(summaryOf) } };
        case "botItems.get": {
          const row = itemOf(params.number);
          const open = STATE.asked && row.number === 1 && !STATE.answered ? [{ ...question }] : [];
          const answered = STATE.answered ? [{ ...question, answeredAt: NOW, answer: STATE.answered }] : [];
          return { ok: true, data: {
            item: row,
            links: links.filter((link) => link.itemNumber === row.number).map(({ itemNumber, ...rest }) => rest),
            timeline: timeline.filter((event) => event.itemNumber === row.number)
              .map(({ itemNumber, ...rest }) => rest),
            questions: open,
            answered,
            liveTasks: row.number === 2 ? ["把偶发超时的测试改成等事件"] : [],
          } };
        }
        case "botItems.needsYou": {
          const count = STATE.asked && !STATE.answered ? 1 : 0;
          return { ok: true, data: { count, bots: count ? [{ botSessionId: BOT, count,
            questions: [{ kind: "question", questionId: "q-1", itemId: "item-1", number: 1,
              title: "把 device-relay 的偶发超时修掉", ask: question.ask,
              options: question.options, recommended: 0 }], tasks: [] }] : [] } };
        }
        case "botItems.answer":
          // The same two facts host-core writes: the question is settled, and an
          // item that was 等你 with nothing else open goes back to working.
          STATE.answered = params.text;
          ledger[0].status = "working";
          emit(IPC.event.botItemsChanged, { botSessionId: BOT });
          emit(IPC.event.notificationChanged, { reason: "items.answered" });
          return { ok: true, data: { item: itemOf(1) } };
        default:
          return { ok: true, data: {} };
      }
    }
    return { ok: true, data: {} };
  },
};

// ---- the shell ------------------------------------------------------------
const frame = () => new Promise(requestAnimationFrame);
async function settle(count) { for (let n = 0; n < (count || 4); n += 1) await frame(); }
function check(value, message) { if (!value) throw new Error(message); }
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

const baseState = useAppStore.getState();
function store(panel) {
  const tab = panel ? botHomeWorkPanelTab(BOT) : null;
  useAppStore.setState({
    ...baseState,
    sessions: [
      { id: BOT, title: "发布看护", role: "bot", createdAt: NOW, updatedAt: NOW },
      { id: "bot-router", title: "Router 后端", role: "bot", createdAt: NOW, updatedAt: NOW },
      { id: "chat-1", title: "1.14.2 发布收尾", role: "user", projectPath: "/repo/Minih-Agent-Desktop",
        createdAt: NOW, updatedAt: NOW },
      { id: "chat-2", title: "Router 的配额告警", role: "user", projectPath: "/repo/Minih-Router",
        createdAt: NOW, updatedAt: NOW },
    ],
    activeSessionId: BOT,
    page: "chat",
    botProfileSessionId: null,
    workspace: { path: "/repo/Minih-Agent-Desktop", name: "Minih-Agent-Desktop" },
    openProjects: [
      { path: "/repo/Minih-Agent-Desktop", name: "Minih-Agent-Desktop" },
      { path: "/repo/Minih-Router", name: "Minih-Router" },
    ],
    openProjectPaths: ["/repo/Minih-Agent-Desktop", "/repo/Minih-Router"],
    activeProjectPath: "/repo/Minih-Agent-Desktop",
    projectMeta: {}, sessionMeta: {},
    providers: [{ id: "minih-router", name: "Minih Router", enabled: true, hasSecret: true,
      models: [{ id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", thinkingLevels: [] }] }],
    providerModels: { "minih-router": [{ modelId: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash" }] },
    loadProviderModels: async () => ({}),
    settings: { theme: "light", defaultMode: "agent", enterToSend: true, onboardingDismissed: true,
      defaultProviderId: "minih-router", defaultModelId: "gemini-3.8-flash" },
    plugins: [], pluginViews: [], isRunning: false, messages: [],
    retainedSessionIds: [BOT], loadingSessionIds: [], selectingSessionId: null,
    runningSessions: {}, transcriptViews: {}, sessionHistory: {}, sessionCompactions: {},
    pendingPlans: {}, pendingAsks: {}, pendingPermissions: {}, planningStates: {},
    queuedPrompts: {}, notifications: [],
    selectSession: async (id) => { useAppStore.setState({ activeSessionId: id }); },
    sendPrompt: async () => true, showToast: () => undefined,
    setBotProfile: () => undefined, setPage: () => undefined,
    renameSession: async () => undefined,
    openWorkPanelTab: () => undefined, closeWorkPanelTab: () => undefined,
    activateWorkPanelTab: () => undefined, setWorkPanelWidth: () => undefined,
    refreshNotifications: async () => undefined,
    workPanelOpen: Boolean(tab), workPanelTabs: tab ? [tab] : [],
    activeWorkPanelTabId: tab ? tab.id : null, workPanelContexts: {}, workPanelWidth: 380,
    workPanelMaximized: false,
  });
}

let transcript = [];
const sidebar = () => React.createElement(Sidebar, {
  sidebarWidth: 260, widthMax: 460, sidebarToggleShortcut: "⌘B",
  onToggleSidebar: () => undefined, onWidthChange: () => undefined,
  onWidthCommit: () => undefined, onResizeCollapse: () => undefined,
});
const panel = () => React.createElement(WorkPanel, {
  containerWidth: 1440, sidebarWidth: 260, sidebarCollapsed: false,
  onAutoCollapseSidebar: () => undefined,
});
const shell = () => React.createElement("div", { className: "app-shell" },
  sidebar(),
  React.createElement("section", { className: "main-pane" },
    React.createElement(ConversationTopbar, {
      sidebarCollapsed: false, workPanelOpen: true,
      onToggleSidebar: () => undefined, onNewTask: () => undefined, onOpenSearch: () => undefined,
    }),
    React.createElement("div", { className: "route-surface route-page shot-stack" },
      React.createElement("div", { className: "shot-turn" }, ...transcript)),
    React.createElement(Composer, { variant: "docked" })),
  ...(useAppStore.getState().workPanelOpen ? [panel()] : []));

// The two turns the messages scene is about: what the bot was told, and what it
// said back.
//
// The wake-up is not written here. Its rows are recorded from the host's own
// write paths and its words from Main's composeWake (see
// crates/host-core/fixtures/bot-wake.fixture.json), so this picture proves
// what the product draws for the message the product sends — a card the test
// composed itself would prove nothing about either.
function itemTurn() {
  return React.createElement(SlotSessionProvider, { key: "item-message", sessionId: BOT },
    React.createElement(MessageRow, {
      isRunning: false,
      message: { id: "bot-wake", role: "user", content: WAKE.message.text, createdAt: NOW },
    }));
}

async function scene(kind) {
  STATE.asked = kind !== "home-groups" && kind !== "item-detail";
  STATE.answered = kind === "answered" ? "等 relay 事件" : null;
  transcript = [];
  // Every picture is the whole shell, the work panel included: the task book asks
  // for one screenshot per state showing sidebar, conversation and panel together.
  store(true);
  if (kind === "home-groups") {
    // Five groups, and a row in each: 等你 holds an item whose bot asked by
    // comment rather than by question, so no card is drawn in this picture.
    ledger[0].status = "needs_you";
    mount(shell());
    await until(() => document.querySelector("[data-bot-items-group='closed']"), "the last group");
    return;
  }
  if (kind === "question-card") {
    ledger[0].status = "needs_you";
    mount(shell());
    await until(() => document.querySelector("[data-bot-item-question='1']"), "the card");
    const field = document.querySelector(".bot-items-question-input");
    field.focus();
    return;
  }
  if (kind === "answered") {
    // The answer has to be clicked: the card greys out from the click, and the
    // re-read that follows is what proves the host stored it.
    ledger[0].status = "needs_you";
    STATE.answered = null;
    mount(shell());
    const card = await until(() => document.querySelector("[data-bot-item-question='1']"), "the card");
    const option = [...card.querySelectorAll(".bot-items-question-option")][0];
    flushSync(() => option.click());
    await until(() => document.querySelector("[data-answered='true']"), "the answered card");
    await until(() => !document.querySelector("[data-bot-needs-badge]"), "the badge to clear");
    return;
  }
  if (kind === "item-detail") {
    ledger[0].status = "needs_you";
    mount(shell());
    const row = await until(() => document.querySelector("[data-bot-item-number='2']"), "the worker's row");
    flushSync(() => row.click());
    await until(() => document.querySelector("[data-bot-item-detail='2']"), "the detail page");
    await until(() => document.querySelector(".bot-item-detail-guard"), "the close guard");
    // N4: the link row's button says its two words on one line.
    //
    // The button's height is fixed, so a wrap does not grow its box — it eats the
    // words into extra lines. The row is therefore squeezed until the label must
    // give up width, and the button's words then have to stay on one line: that is
    // the case that broke before the rule existed, and the only one where a wrap
    // shows at all.
    const openButton = await until(() => document.querySelector(
      "[data-bot-item-link='task'] .bot-item-detail-button"), "the open-session button");
    const label = document.querySelector("[data-bot-item-link='task'] .bot-item-link-label");
    const buttonStyle = getComputedStyle(openButton);
    const linkRow = openButton.parentElement;
    const rowWidth = linkRow.getBoundingClientRect().width;
    linkRow.style.maxWidth = Math.round(rowWidth * 0.72) + "px";
    const squeezed = openButton.clientWidth - parseFloat(buttonStyle.paddingLeft || "0")
      - parseFloat(buttonStyle.paddingRight || "0");
    const range = document.createRange();
    range.selectNodeContents(openButton);
    const textWidth = range.getBoundingClientRect().width;
    const lines = range.getClientRects().length;
    check(textWidth <= squeezed + 1,
      "the open-session button's words need " + Math.round(textWidth)
      + "px in " + Math.round(squeezed) + "px of inner width");
    check(lines === 1, "the open-session button's words are drawn on " + lines + " lines");
    // The label is the piece that gives up width: it is what keeps the button
    // whole when the panel is narrow.
    check(label.scrollWidth > label.clientWidth,
      "the label did not give up width to the button (" + label.clientWidth + "px)");
    check(Math.abs(label.getBoundingClientRect().top - openButton.getBoundingClientRect().top) < 12,
      "the open-session button dropped off the label's line");
    linkRow.style.maxWidth = "";
    // N3: the stage in a link row is the app's word for it, never the host's
    // person/accept.
    const stageText = document.querySelector("[data-bot-item-link='task'] .bot-item-link-stage")
      .textContent.trim();
    check(stageText === "待验收", "the link row shows the stage as " + JSON.stringify(stageText));
    return;
  }
  if (kind === "item-message") {
    ledger[0].status = "working";
    transcript = [
      itemTurn(),
      React.createElement(TranscriptProse, { key: "reply", streaming: false, source:
        "改完了，PR #412 挂着等 CI。这个测试原来固定睡 5 秒，现在等 relay 的事件，"
        + "慢机上也不会偶发失败。\n\n"
        + "- 只动了 device-relay/test/relay.test.ts\n"
        + "- 顺手把等待上限从 5 秒提到 10 秒\n\n"
        + "CI 绿了我就回来关掉这件事。" }),
    ];
    mount(shell());
    // The product's own card, drawn by the real row: the message it renders is
    // the one host-core composed, and it says so in the app's words.
    const card = await until(() => document.querySelector("[data-bot-wake]"),
      "the item message card");
    // One row per thing the message carried: the item's two changes, then the
    // fired wait — what the host owed, drawn by the card this file does not build.
    check(card.getAttribute("data-bot-wake")
      === String(WAKE.message.data.items.length + WAKE.message.data.waits.length),
      "the card drew " + card.getAttribute("data-bot-wake") + " lines, Main sent "
      + (WAKE.message.data.items.length + WAKE.message.data.waits.length));
    const cardText = card.textContent;
    // The template is a protocol message, not product copy: a person reading the
    // panel must not meet "Item update" or an English "was attached".
    for (const leak of ["Item update", "was attached", "is now at"]) {
      check(!cardText.includes(leak), "the card shows the template's own words: " + leak);
    }
    // One line per change, each naming its item.
    check(WAKE.message.data.items.every((line) => cardText.includes("#" + line.number)),
      "a line does not name its item: " + cardText);
    // The raw text is behind a disclosure, closed by default.
    const toggle = card.querySelector(".bot-wake-toggle");
    check(toggle, "the card has no disclosure for the raw text");
    check(toggle.getAttribute("aria-expanded") === "false", "the raw text starts expanded");
    check(!card.querySelector(".bot-wake-raw"), "the raw text is drawn before it is opened");
    return;
  }
  if (kind === "quiet") {
    ledger[0].status = "working";
    transcript = [
      itemTurn(),
      React.createElement(TranscriptProse, { key: "quiet", streaming: false, source: "[[QUIET]]" }),
    ];
    mount(shell());
    await until(() => document.querySelector("[data-transcript-quiet='true']"), "the quiet line");
    return;
  }
  if (kind === "auto-run") {
    // The 自动运行 group is the last thing in the Home tab, and a picture of it is
    // the whole shell scrolled to where the promises are: two armed waits, and the
    // ones that ended with the result the host gave them.
    ledger[0].status = "working";
    transcript = [];
    mount(shell());
    const group = await until(() => document.querySelector("[data-bot-autorun]"),
      "the automatic-run group");
    check(group.getAttribute("data-bot-autorun") === "2",
      "the group drew " + group.getAttribute("data-bot-autorun") + " armed waits, the host holds 2");
    // Armed rows name their trigger in the app's words, never the host's shape.
    const trigger = document.querySelector("[data-bot-autorun-wait='w-stage'] .bot-autorun-trigger");
    check(trigger && trigger.textContent.includes("待验收"),
      "the event wait's trigger is not the app's words: " + (trigger && trigger.textContent));
    for (const leak of ["taskStage", "person/accept", "byAt"]) {
      check(!group.textContent.includes(leak), "the group shows the host's shape: " + leak);
    }
    // The ended rows are folded away; the picture opens them, because a result
    // nobody can see is the one thing this group exists to show.
    const toggle = await until(() => document.querySelector(".bot-autorun-ended-toggle"),
      "the ended toggle");
    flushSync(() => toggle.click());
    await until(() => document.querySelector("[data-bot-autorun-result='fired']"),
      "an ended row with its result");
    check(document.querySelector("[data-bot-autorun-result='cancelled']"),
      "the cancelled wait is missing from the ended rows");
    group.scrollIntoView({ block: "end" });
    await settle(2);
    // And the group has to be inside the picture: a scrolled-away section is the
    // one way a screenshot can assert everything and show nothing.
    const box = group.getBoundingClientRect();
    check(box.top >= 0 && box.bottom <= window.innerHeight + 1,
      "the automatic-run group is outside the picture: " + Math.round(box.top)
      + "–" + Math.round(box.bottom) + " of " + window.innerHeight);
    return;
  }
  throw new Error("unknown scene " + kind);
}

window.shot = {
  async render(kind, theme) {
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.platform = "darwin";
    try {
      await scene(kind);
      await settle(6);
      // A picture is of the product shell, so every region of it has to be on
      // screen: the sidebar with its navigation and Bots group, the conversation
      // with its composer, and the work panel. A capture missing one of them would
      // still look like a screenshot and would not be one.
      for (const [selector, label] of [
        [".app-shell .sidebar", "the sidebar"],
        [".sidebar-destinations, .sidebar nav", "the sidebar navigation"],
        ["[data-sidebar-bot-home-group]", "the Bots group"],
        [".main-pane .conversation-topbar", "the conversation header"],
        [".main-pane .composer-stack", "the composer"],
        [".work-panel", "the work panel"],
      ]) {
        if (!document.querySelector(selector)) throw new Error(label + " is not on screen");
      }
      // Two strings a person reads on every one of these screens, and which both
      // silently fell back to their generic copy before this change: the panel's
      // outer tab names the bot, and the composer says who the message is for.
      const tabText = [...document.querySelectorAll(".work-panel-tab-label")]
        .map((node) => node.textContent.trim()).join(" ");
      if (!tabText.includes("发布看护")) {
        throw new Error("the panel's tab does not name the bot: " + tabText);
      }
      // The composer is a contenteditable, so its placeholder is a node rather
      // than an attribute.
      const field = document.querySelector(".main-pane .composer-stack [role='textbox']");
      const placeholder = field?.getAttribute("aria-placeholder") ?? "";
      if (!placeholder.includes("发布看护")) {
        throw new Error("the composer does not name the bot: " + placeholder);
      }
      finishAnimations();
      await settle(2);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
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
  .shot-stack { display: flex; flex-direction: column; gap: 14px;
    padding: calc(var(--ds-toolbar-height) + 16px) 24px 16px; min-height: 0; }
  .shot-turn { display: flex; flex-direction: column; gap: 14px; }
`;

const scenes = ["home-groups", "question-card", "answered", "item-detail", "item-message", "quiet"];

test(
  "the ledger's six screens and slice 3's two wait surfaces, dark and light",
  { skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false, timeout: 300_000 },
  async () => {
    await mkdir(artifactRoot, { recursive: true });
    await mkdir(waitArtifactRoot, { recursive: true });
    const workDir = await mkdtemp(join(tmpdir(), "pi-bot-items-shot-"));
    const workletStub = join(workDir, "pcm-worklet-stub.js");
    await writeFile(workletStub, 'export default "";\n');
    await bundle({
      // The recorded item message replaces the placeholder in the same string the
      // bundle is built from, so the renderer's input is host-core's own bytes.
      stdin: {
        contents: fixture.replace("__BOT_WAKE__", `(${JSON.stringify(wake).trim()})`),
        resolveDir: join(root, "scripts", "e2e"),
        loader: "tsx",
      },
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
      // The surfaces pull in the brand mark and the KaTeX stylesheet the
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
        for (const scene of scenes) {
          plan.push({ theme, width, scene, name: scene, dir: artifactRoot });
        }
      }
    }
    // The two wait surfaces (brief slice 3 §7) write to their own folder. The
    // 自动运行 group needs the wide shell to show the panel beside the
    // conversation; the wake card is a transcript surface, so the narrow pane is
    // the case worth checking. Both palettes, one width each: four pictures.
    for (const theme of ["dark", "light"]) {
      plan.push({ theme, width: 1440, scene: "auto-run", name: "auto-run", dir: waitArtifactRoot });
      plan.push({ theme, width: 1024, scene: "item-message", name: "wake-card", dir: waitArtifactRoot });
    }

    const mainSource = [
      'const { app, BrowserWindow } = require("electron");',
      'const path = require("node:path");',
      'app.setPath("userData", path.join(__dirname, "profile"));',
      "const plan = " + JSON.stringify(plan) + ";",
      "app.whenReady().then(async () => {",
      "  const win = new BrowserWindow({ show: false, width: 1440, height: 900, useContentSize: true,",
      "    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });",
      "  let failure = null;",
      "  try {",
      '    await win.loadFile(path.join(__dirname, "index.html"));',
      '    await win.webContents.executeJavaScript(',
      '      "new Promise((resolve, reject) => { const deadline = Date.now() + 20000; const tick = () => { if (window.shot) return resolve(true); if (Date.now() > deadline) return reject(new Error(\'renderer never loaded\')); setTimeout(tick, 50); }; tick(); })",',
      "    );",
      "    for (const entry of plan) {",
      "      win.setContentSize(entry.width, 900);",
      '      const rendered = await win.webContents.executeJavaScript("window.shot.render(" + JSON.stringify(entry.scene) + "," + JSON.stringify(entry.theme) + ")");',
      '      if (!rendered || rendered.ok !== true) throw new Error("scene " + entry.scene + " did not render: " + JSON.stringify(rendered));',
      "      await new Promise((resolve) => setTimeout(resolve, 150));",
      "      const image = await win.webContents.capturePage();",
      '      require("node:fs").writeFileSync(path.join(entry.dir, entry.name + "-" + entry.theme + "-" + entry.width + ".png"), image.toPNG());',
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
    assert.equal(code, 0, "the item ledger screenshot run failed; see stderr above");
    for (const entry of plan) {
      const file = join(entry.dir, `${entry.name}-${entry.theme}-${entry.width}.png`);
      assert.ok(readFileSync(file).length > 1000, `${entry.scene} ${entry.theme} ${entry.width} was not captured`);
    }
    await rm(workDir, { recursive: true, force: true });
  },
);
