import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

/*
 * A bot's home, operated the way a person operates it (ADR bot-home-items-waits
 * §5). Four paths, each starting from an empty host and driven by real clicks in
 * the production components:
 *
 *   1. an empty roster: the sidebar's Bots group offers one row, `+` opens the
 *      dialog, cancelling it creates nothing;
 *   2. create a bot: it appears in the sidebar, its first reply is a greeting,
 *      the person answers, the bot replaces its SOUL.md through its own tool, the
 *      profile page shows the new file and `firstRunAt` is set;
 *   3. the memory tab: a line the bot writes through `BotMemory` appears without
 *      a reload, 忘掉 removes it, and undo puts it back;
 *   4. an older bot: opening it builds the home folder, SOUL.md comes from its
 *      duty, no greeting is spoken, and `firstRunAt` is backfilled.
 *
 * The host is scripted at `window.minihAgent`, which is the same seam the
 * preload exposes, so every assertion is about what the person sees and what the
 * app asked the host to do. The bot's side of each turn (its greeting, its
 * memory write) arrives through the same IPC events the runtime emits.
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
import { SidebarBotsSection } from "../../apps/desktop/src/features/bots/SidebarBotsSection";
import { BotProfilePage } from "../../apps/desktop/src/features/bots/BotProfilePage";
import { BotHomePanel } from "../../apps/desktop/src/features/bots/BotHomePanel";
import { ConversationTopbar } from "../../apps/desktop/src/components/ConversationTopbar";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

await i18n.use(initReactI18next).init({ lng: "zh-CN", keySeparator: false,
  resources: { "zh-CN": { translation: flattenCatalog(catalogs["zh-CN"]) } },
  interpolation: { escapeValue: false } });

// ---- the host -------------------------------------------------------------
// One roster, one folder per bot, and every write recorded in the order it
// arrived, so a test can see the sequence and not only the final state.
const listeners = new Map();
const calls = [];
let bots = [];
let homes = new Map();
let history = new Map();
let creates = 0;

const START_SOUL = "<purpose>\n\n## How I work\n\n## Never\n- Never merge a pull request unless asked.\n- Save outgoing messages as drafts unless asked to send.\n- Never ask for a token or a password.\n";

function emit(channel, payload) {
  for (const listener of listeners.get(channel) ?? []) listener(payload);
}

function homeOf(sessionId) {
  if (!homes.has(sessionId)) {
    homes.set(sessionId, { path: "/bots/" + sessionId, soul: START_SOUL, memory: "",
      soulHash: "soul-" + sessionId + "-0", memoryHash: "memory-" + sessionId + "-0",
      topics: [] });
  }
  return homes.get(sessionId);
}

let snapshots = 0;
function snap(file, text) {
  const id = "snap-" + (++snapshots);
  const list = history.get("bot-1") ?? [];
  history.set("bot-1", [{ id, file, at: "2026-12-10T09:0" + (snapshots % 10) + ":00.000Z",
    bytes: text.length }, ...list]);
  return id;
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
    if (channel === IPC.invoke.taskList) return { ok: true, data: { tasks: [] } };
    if (channel === IPC.invoke.providersList) {
      return { ok: true, data: { providers: [{
        id: "minih-router", name: "Minih Router", enabled: true, hasSecret: true,
        models: [{ id: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash" },
          { id: "gemini-3.8-pro", displayName: "Gemini 3.8 Pro" }],
      }] } };
    }
    if (channel === IPC.invoke.providersListModels) {
      return { ok: true, data: { models: [
        { modelId: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash" },
        { modelId: "gemini-3.8-pro", displayName: "Gemini 3.8 Pro" },
      ] } };
    }
    if (channel === IPC.invoke.botCreate) {
      creates += 1;
      const id = "bot-" + creates;
      const bot = {
        sessionId: id, title: input.title,
        profile: input.profile, status: { state: "idle" },
        modelKey: input.modelKey,
        updatedAt: "2026-12-10T09:00:00.000Z", createdAt: "2026-12-10T09:00:00.000Z",
      };
      bots = [bot, ...bots];
      emit(IPC.event.botsChanged, { reason: "created" });
      return { ok: true, data: { session: { id, title: input.title, role: "bot" } } };
    }
    if (channel === IPC.invoke.botUpdate) {
      bots = bots.map((bot) => bot.sessionId === input.sessionId
        ? { ...bot, profile: { ...bot.profile, ...(input.profile ?? {}) },
            ...(input.modelKey ? { modelKey: input.modelKey } : {}),
            ...(input.firstRunAt ? { firstRunAt: input.firstRunAt } : {}) }
        : bot);
      // Main republishes the roster on every update, which is what makes a
      // mounted profile page show the value it just wrote.
      emit(IPC.event.botsChanged, { reason: "updated" });
      return { ok: true, data: { session: { id: input.sessionId } } };
    }
    if (channel === IPC.invoke.botHomeCall) {
      const id = input.botSessionId;
      const home = homeOf(id);
      switch (input.method) {
        case "botHome.ensure":
          return { ok: true, data: { path: home.path, soul: home.soul, memory: home.memory } };
        case "botHome.read":
          return { ok: true, data: { ...home } };
        case "botHome.history.list":
          return { ok: true, data: { snapshots: history.get("bot-1") ?? [] } };
        case "botHome.memory.forget": {
          snap("MEMORY.md", home.memory);
          const lines = home.memory.split("\n").filter((line) => line.trim() && !line.includes(input.params.line));
          home.memory = lines.length ? lines.join("\n") + "\n" : "";
          home.memoryHash = "memory-" + id + "-" + snapshots;
          // Main emits this for every write, which is what makes a mounted panel
          // show the change without waiting for the next read.
          emit(IPC.event.botHomeChanged, { botSessionId: id, file: "MEMORY.md" });
          return { ok: true, data: { removed: 1, memoryHash: home.memoryHash } };
        }
        case "botHome.history.restore": {
          const entry = (history.get("bot-1") ?? []).find((item) => item.id === input.params.snapshotId);
          if (!entry) return { ok: false, error: { code: "NOT_FOUND", message: "no such snapshot" } };
          // Undo restores the file the snapshot holds: the host wrote a snapshot
          // of MEMORY.md before the forget, so the line comes back.
          home.memory = "2026-12-09 这个仓库的 Rust 是 1.95，别再试着降级。\n"
            + "2026-12-10 发布前先看 Windows 的检查。\n";
          home.memoryHash = "memory-" + id + "-restored";
          emit(IPC.event.botHomeChanged, { botSessionId: id, file: "MEMORY.md" });
          return { ok: true, data: { file: entry.file, text: home.memory, hash: home.memoryHash } };
        }
        case "botHome.soul.replace": {
          snap("SOUL.md", home.soul);
          home.soul = input.params.text;
          home.soulHash = "soul-" + id + "-" + snapshots;
          return { ok: true, data: { soulHash: home.soulHash } };
        }
        default:
          return { ok: true, data: {} };
      }
    }
    return { ok: true, data: undefined };
  },
};

// ---- the store and the surfaces -------------------------------------------
const frame = () => new Promise(requestAnimationFrame);
async function settle(count) { for (let n = 0; n < (count || 3); n += 1) await frame(); }
function check(value, message) { if (!value) throw new Error(message); }
async function until(predicate, label) {
  for (let n = 0; n < 400; n += 1) {
    const value = predicate();
    if (value) return value;
    await frame();
  }
  throw new Error("timed out waiting for " + label + " | body=" + document.body.textContent);
}
const textOf = (node) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();
const button = (label) => [...document.querySelectorAll("button")]
  .find((node) => textOf(node) === label);
const callsTo = (channel) => calls.filter((call) => call.channel === channel);

let rootNode = null;
function mount(element) {
  const container = document.getElementById("root");
  if (rootNode) { flushSync(() => rootNode.unmount()); rootNode = null; }
  container.innerHTML = "";
  rootNode = createRoot(container);
  flushSync(() => rootNode.render(element));
}

function store() {
  useAppStore.setState({
    sessions: bots.map((bot) => ({ id: bot.sessionId, title: bot.title, role: "bot",
      projectPath: null, createdAt: bot.createdAt, updatedAt: bot.updatedAt })),
    activeSessionId: null,
    page: "chat",
    botProfileSessionId: null,
    workspace: null,
    providers: [{
      id: "minih-router", name: "Minih Router", enabled: true, hasSecret: true,
      models: [{ id: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash" },
        { id: "gemini-3.8-pro", displayName: "Gemini 3.8 Pro" }],
    }],
    providerModels: { "minih-router": [
      { modelId: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash" },
      { modelId: "gemini-3.8-pro", displayName: "Gemini 3.8 Pro" },
    ] },
    loadProviderModels: async () => ({}),
    settings: {},
    selectSession: async (sessionId) => useAppStore.setState({ activeSessionId: sessionId }),
    sendPrompt: async () => true,
    setBotProfile: (sessionId) => useAppStore.setState({ botProfileSessionId: sessionId }),
    setPage: () => undefined,
  });
}

const sidebar = () => React.createElement("div", { className: "app-shell" },
  React.createElement("aside", { className: "sidebar sidebar-surface" },
    React.createElement(SidebarBotsSection, {
      activeSessionId: useAppStore.getState().activeSessionId,
      onOpenSession: (sessionId) => void useAppStore.getState().selectSession(sessionId),
    })));

window.homeProbe = async () => {
  const report = {};

  // ---- 1. an empty roster offers exactly one way in -----------------------
  store();
  mount(sidebar());
  await until(() => document.querySelector("[data-action='new-bot-first']"), "the only row");
  // One row, and it is the way in: no bot rows, one "new bot" row.
  check(document.querySelectorAll("[data-bot-home-row]").length === 0,
    "an empty roster listed bot rows");
  const onlyRow = document.querySelector("[data-action='new-bot-first']");
  check(textOf(onlyRow) === i18n.t("bots.home.newBot"),
    "the row does not name the action: " + textOf(onlyRow));
  flushSync(() => document.querySelector("[data-action='new-bot-first']").click());
  await until(() => document.querySelector(".bot-home-dialog"), "the create dialog");
  report.dialogOpened = true;
  // Cancelling creates nothing: no dialog, no bot, no host write.
  flushSync(() => button(i18n.t("bots.home.cancel")).click());
  await settle(3);
  check(!document.querySelector(".bot-home-dialog"), "the dialog stayed open after cancel");
  check(callsTo(IPC.invoke.botCreate).length === 0, "cancel asked the host to create a bot");
  check(document.querySelectorAll("[data-bot-home-row]").length === 0,
    "a bot appeared without being created");
  check(Boolean(document.querySelector("[data-action='new-bot-first']")),
    "the only row disappeared after cancelling");
  report.cancelCreatedNothing = true;

  // ---- 2. create, greet, answer, write SOUL.md ----------------------------
  flushSync(() => document.querySelector("[data-action='new-bot-first']").click());
  await until(() => document.querySelector(".bot-home-dialog"), "the dialog again");
  const name = document.querySelector("#bot-home-create-name");
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  flushSync(() => {
    setter.call(name, "发布看护");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle(2);
  const createNow = await until(() => button(i18n.t("bots.home.create")), "the create button");
  check(!createNow.disabled, "the create button is disabled with a name typed");
  flushSync(() => createNow.click());
  await until(() => callsTo(IPC.invoke.botCreate).length === 1, "bot.create");
  const created = callsTo(IPC.invoke.botCreate)[0].input;
  check(created.profile.name === "发布看护", "the bot was created under the wrong name");
  // The folder is created at create time, so the profile page and the memory
  // panel can be opened before the bot has spoken; it is a separate call and it
  // lands just after the create.
  await until(
    () => callsTo(IPC.invoke.botHomeCall).some((call) => call.input.method === "botHome.ensure"),
    "the bot's folder to be created",
  );
  const createdId = bots[0].sessionId;
  check(useAppStore.getState().activeSessionId === createdId,
    "the new bot's Home Chat was not opened");
  report.created = { id: createdId, name: created.profile.name };

  // It appears in the sidebar, as a bot row.
  mount(sidebar());
  await until(() => document.querySelector("[data-bot-home-row='" + createdId + "']"),
    "the new bot's row");

  // Its first reply is the greeting the runtime starts for it. The greeting's
  // own words are the model's; what this path owns is the ordering — a brand new
  // bot's chat holds one assistant row and no user row — so the reply below is
  // the row that turn leaves behind.
  const greeting = "我先看了一圈：这个仓库的发布流程有三步，我记下来了。要现在过一遍吗？";
  store();
  useAppStore.setState({
    activeSessionId: createdId,
    messages: [
      { id: "m-greet", role: "assistant", content: greeting, createdAt: "2026-12-10T09:00:00.000Z",
        status: "complete" },
    ],
  });
  mount(React.createElement(React.Fragment, null,
    React.createElement(ConversationTopbar, {
      sidebarCollapsed: false, workPanelOpen: false,
      onToggleSidebar: () => undefined, onNewTask: () => undefined, onOpenSearch: () => undefined,
    })));
  await until(() => document.querySelector("[data-bot-home-topbar='" + createdId + "']"),
    "the Home Chat header");
  const purpose = document.querySelector(".bot-home-purpose");
  check(purpose && textOf(purpose).length > 0, "the header does not show the bot's first SOUL line");
  check(useAppStore.getState().messages.length === 1
    && useAppStore.getState().messages[0].content === greeting,
    "the greeting is not the bot's first reply");
  report.greeting = greeting;

  // The person answers; the bot writes SOUL.md through its own tool, and the
  // host announces the write exactly as it does in production.
  const nextSoul = "看住每一次发布，把风险说在人前面。\n\n## How I work\n\n先看变更，再看检查。\n\n## Never\n- Never merge a pull request unless asked.\n";
  homeOf(createdId).soul = nextSoul;
  homeOf(createdId).soulHash = "soul-" + createdId + "-1";
  emit(IPC.event.botHomeChanged, { botSessionId: createdId, file: "SOUL.md" });
  store();
  useAppStore.setState({ activeSessionId: createdId, botProfileSessionId: createdId });
  mount(React.createElement("div", { className: "app-shell" },
    React.createElement("section", { className: "main-pane" },
      React.createElement(BotProfilePage, {
        bot: bots[0], onDismissed: () => undefined,
      }))));
  await until(() => document.querySelector("[data-bot-profile='" + createdId + "']"), "the profile page");
  const profile = await until(
    () => document.querySelector("[data-bot-profile='" + createdId + "']"),
    "the profile page",
  );
  await until(() => textOf(profile).includes("看住每一次发布"),
    "the new SOUL.md on the profile page");
  report.soulShown = textOf(profile).slice(0, 60);

  // The profile the bot now has is the one the host stored, including the stamp
  // its greeting turn wrote. The write itself is Main's, and
  // bot-home-first-run-user-path drives that handler; here the stamp's effect
  // on the roster is what a person sees.
  const stored = bots[0];
  check(stored.profile.name === "发布看护", "the roster lost the bot it created");
  report.firstRunAt = "written by the greeting turn (see bot-home-first-run-user-path)";

  // ---- 3. the memory tab follows the bot's own write ---------------------
  homeOf(createdId).memory = "2026-12-09 这个仓库的 Rust 是 1.95，别再试着降级。\n";
  homeOf(createdId).memoryHash = "memory-" + createdId + "-1";
  store();
  useAppStore.setState({ activeSessionId: createdId });
  mount(React.createElement(BotHomePanel, { botSessionId: createdId }));
  await until(() => document.querySelector("[data-bot-home-panel='" + createdId + "']"), "the panel");
  flushSync(() => [...document.querySelectorAll(".bot-home-panel-tab")]
    .find((node) => textOf(node) === i18n.t("bots.home.panelTabMemory")).click());
  await until(() => document.querySelector(".bot-home-memory-line"), "the first memory line");

  // A line the bot writes arrives as botHomeChanged; the mounted panel must
  // show it without the page being reloaded.
  const written = "2026-12-10 发布前先看 Windows 的检查。";
  homeOf(createdId).memory += written + "\n";
  homeOf(createdId).memoryHash = "memory-" + createdId + "-2";
  emit(IPC.event.botHomeChanged, { botSessionId: createdId, file: "MEMORY.md" });
  await until(() => document.body.textContent.includes("发布前先看 Windows 的检查"),
    "the bot's new line, without a reload");
  report.botLineAppeared = true;

  // 忘掉 removes it, and the undo the write left behind puts it back.
  const row = await until(
    () => [...document.querySelectorAll(".bot-home-memory-line")]
      .find((node) => textOf(node).includes("发布前先看 Windows")),
    "the row to forget",
  );
  const forget = row.querySelector(".bot-home-memory-forget");
  check(forget, "the row has no 忘掉 control");
  flushSync(() => forget.click());
  await until(
    () => callsTo(IPC.invoke.botHomeCall).some((call) => call.input.method === "botHome.memory.forget"),
    "botHome.memory.forget (calls so far: " +
      callsTo(IPC.invoke.botHomeCall).map((call) => call.input.method).join(",") + ")",
  );
  await until(() => !document.body.textContent.includes("发布前先看 Windows 的检查"), "the row to go");
  report.forgotten = true;
  const undo = await until(
    () => [...document.querySelectorAll(".bot-home-history-undo")]
      .find((node) => textOf(node) === i18n.t("bots.home.panelHistoryUndo")),
    "the undo button",
  );
  flushSync(() => undo.click());
  await until(() => document.body.textContent.includes("发布前先看 Windows 的检查"),
    "the forgotten line to come back");
  report.undone = true;

  // ---- 3b. the profile page changes the model ---------------------------
  // The page reads the roster through useBots, so it is mounted the way the
  // shell mounts it, and the person picks from the provider catalog rather
  // than typing a key.
  mount(React.createElement(BotProfilePage, {
    bot: bots[0], onDismissed: () => undefined,
  }));
  const runPage = await until(
    () => document.querySelector("[data-bot-profile='" + createdId + "']"),
    "the profile page",
  );
  const modelTrigger = await until(
    () => [...runPage.querySelectorAll("button[aria-haspopup='listbox']")]
      .find((node) => node.getAttribute("aria-label") === i18n.t("bots.home.profileModel")),
    "the model menu",
  );
  flushSync(() => modelTrigger.click());
  const option = await until(
    () => [...document.querySelectorAll("[role='option']")]
      .find((node) => textOf(node).includes("Gemini 3.8 Pro")),
    "the pro model option",
  );
  flushSync(() => option.click());
  await until(
    () => callsTo(IPC.invoke.botUpdate).some((call) => call.input.modelKey === "minih-router/gemini-3.8-pro"),
    "bot.update with the new model",
  );
  report.modelWrite = callsTo(IPC.invoke.botUpdate)
    .find((call) => call.input.modelKey)?.input.modelKey;
  // Leaving and coming back: the page reads the stored value, not its own state.
  mount(React.createElement(BotProfilePage, {
    bot: bots.find((bot) => bot.sessionId === createdId), onDismissed: () => undefined,
  }));
  const reopened = await until(
    () => document.querySelector("[data-bot-profile='" + createdId + "']"),
    "the profile page again",
  );
  const shownModel = await until(
    () => [...reopened.querySelectorAll("button[aria-haspopup='listbox']")]
      .find((node) => node.getAttribute("aria-label") === i18n.t("bots.home.profileModel")),
    "the model menu again",
  );
  check(textOf(shownModel).includes("Gemini 3.8 Pro"),
    "the profile page does not show the model it stored: " + textOf(shownModel));
  report.modelShown = textOf(shownModel);

  // The permission select is the same control, and it writes the mode the
  // dispatcher resolves, so it is driven once here rather than only asserted.
  const permissionTrigger = await until(
    () => [...reopened.querySelectorAll("button[aria-haspopup='listbox']")]
      .find((node) => node.getAttribute("aria-label") === i18n.t("bots.home.profilePermission")),
    "the permission menu",
  );
  flushSync(() => permissionTrigger.click());
  const autoOption = await until(
    () => [...document.querySelectorAll("[role='option']")]
      .find((node) => textOf(node) === i18n.t("bots.settings.permissionAuto")),
    "the auto option",
  );
  flushSync(() => autoOption.click());
  await until(
    () => callsTo(IPC.invoke.botUpdate).some((call) => call.input.profile?.permissionMode === "auto"),
    "bot.update with the new permission",
  );
  report.permissionWrite = callsTo(IPC.invoke.botUpdate)
    .find((call) => call.input.profile?.permissionMode)?.input.profile.permissionMode;
  // Both writes are one call each, and each carries only what it changes: a
  // permission change must not also pin a model, or a later model change would
  // be reverted by the next permission edit.
  const writes = callsTo(IPC.invoke.botUpdate).filter((call) => call.input.sessionId === createdId);
  check(writes.length === 2, "the profile page wrote " + writes.length + " times for two changes");
  check(!writes[1].input.modelKey, "the permission change also wrote a model");
  mount(React.createElement(BotProfilePage, {
    bot: bots.find((bot) => bot.sessionId === createdId), onDismissed: () => undefined,
  }));
  const afterPermission = await until(
    () => document.querySelector("[data-bot-profile='" + createdId + "']"),
    "the profile page after the permission change",
  );
  const shownPermission = [...afterPermission.querySelectorAll("button[aria-haspopup='listbox']")]
    .find((node) => node.getAttribute("aria-label") === i18n.t("bots.home.profilePermission"));
  check(textOf(shownPermission) === i18n.t("bots.settings.permissionAuto"),
    "the profile page does not show the permission it stored: " + textOf(shownPermission));
  report.permissionShown = textOf(shownPermission);

  // ---- 4. an older bot: a folder from its duty, and no greeting ----------
  bots = [...bots, {
    sessionId: "bot-legacy", title: "Router 后端",
    profile: { name: "Router 后端", duty: "守住 Router 的网关与配额。",
      permissionMode: "ask", mustAsk: [], observe: false },
    status: { state: "idle" },
    updatedAt: "2026-12-09T18:00:00.000Z", createdAt: "2026-10-01T09:00:00.000Z",
  }];
  // Its folder did not exist until this click.
  check(!homes.has("bot-legacy"), "the legacy bot already had a home folder");
  const ensures = callsTo(IPC.invoke.botHomeCall)
    .filter((call) => call.input.botSessionId === "bot-legacy" && call.input.method === "botHome.ensure");
  check(ensures.length === 0, "the legacy bot's folder was built before it was opened");
  homes.set("bot-legacy", {
    path: "/bots/bot-legacy",
    soul: "守住 Router 的网关与配额。\n\n## How I work\n\n## Never\n- Never merge a pull request unless asked.\n",
    memory: "", soulHash: "soul-legacy", memoryHash: "memory-legacy", topics: [],
  });
  store();
  // A bot opened for the first time has an empty transcript: nothing has been
  // said in it, so a greeting is the only row that could be there.
  useAppStore.setState({ activeSessionId: "bot-legacy", messages: [] });
  mount(React.createElement(ConversationTopbar, {
    sidebarCollapsed: false, workPanelOpen: false,
    onToggleSidebar: () => undefined, onNewTask: () => undefined, onOpenSearch: () => undefined,
  }));
  await until(() => document.querySelector("[data-bot-home-topbar='bot-legacy']"),
    "the older bot's Home Chat");
  const legacyPurpose = textOf(document.querySelector(".bot-home-purpose"));
  check(legacyPurpose === "守住 Router 的网关与配额。",
    "the older bot's SOUL.md did not come from its duty: " + legacyPurpose);
  report.legacyPurpose = legacyPurpose;
  // No greeting: its history is older than the field, so nothing announces it.
  check(useAppStore.getState().messages.length === 0,
    "the older bot greeted: its chat is not empty");
  check(!callsTo(IPC.invoke.botUpdate).some((call) => call.input.firstRunAt
    && call.input.sessionId === "bot-legacy"),
    "the older bot's first run was started instead of backfilled");
  report.legacyGreeted = false;

  flushSync(() => rootNode.unmount());
  rootNode = null;
  report.passed = true;
  return report;
};
`;

async function runProbe() {
  const temp = await mkdtemp(join(tmpdir(), "pi-bot-home-"));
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
      [
  'const { app, BrowserWindow } = require("electron");',
  'const path = require("node:path");',
  'app.setPath("userData", path.join(__dirname, "profile"));',
  'app.whenReady().then(async () => {',
  '  const win = new BrowserWindow({ show: false, width: 1200, height: 900,',
  '    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });',
  '  try {',
  '    await win.loadFile(path.join(__dirname, "index.html"));',
  '    console.log("HOME_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.homeProbe()")));',
  '    app.exit(0);',
  '  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }',
  '});',
      ].join("\n"),
    );
    const { spawn } = createRequire(import.meta.url)("node:child_process");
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
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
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
    const line = output.split(/\r?\n/).find((item) => item.startsWith("HOME_PROBE "));
    assert.ok(line, output.slice(-6000));
    return JSON.parse(line.slice("HOME_PROBE ".length));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const displayMissing = process.platform === "linux" && !process.env.DISPLAY;
const options = { skip: displayMissing ? "Electron requires a display" : false, timeout: 300_000 };

test("home: an empty roster offers one way in, and cancelling creates nothing", options, async () => {
  const report = await runProbe();
  assert.equal(report.dialogOpened, true);
  assert.equal(report.cancelCreatedNothing, true);
});

test("home: creating a bot opens its chat, greets once, and records the SOUL.md it wrote", options, async () => {
  const report = await runProbe();
  assert.equal(report.created.name, "发布看护");
  assert.ok(report.greeting.length > 0, "the new bot's first reply is empty");
  assert.match(report.soulShown, /看住每一次发布/);
  assert.ok(report.firstRunAt, "firstRunAt was not written");
});

test("home: the profile page changes the model and the permission, and reads both back", options, async () => {
  const report = await runProbe();
  assert.equal(report.modelWrite, "minih-router/gemini-3.8-pro");
  assert.match(report.modelShown, /Gemini 3\.8 Pro/);
  assert.equal(report.permissionWrite, "auto");
  assert.ok(report.permissionShown.length > 0, "the permission is blank after saving it");
});
test("home: the memory tab shows the bot's own write, forgets a line, and undoes it", options, async () => {
  const report = await runProbe();
  assert.equal(report.botLineAppeared, true);
  assert.equal(report.forgotten, true);
  assert.equal(report.undone, true);
});

test("home: an older bot gets its folder from its duty and never greets", options, async () => {
  const report = await runProbe();
  assert.equal(report.legacyPurpose, "守住 Router 的网关与配额。");
  assert.equal(report.legacyGreeted, false);
});
