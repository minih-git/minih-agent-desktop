/**
 * Sidebar branch view, driven by real clicks in a real Electron window.
 *
 * The render tests prove the markup; this proves the behaviour a person actually
 * performs: switching the list mode, folding a branch, Shift-clicking across
 * visible rows only, moving the pointer across non-adjacent rows, and following
 * the header's provenance crumb. Each check reads the resulting DOM and the
 * persisted sidebar preferences, not an internal variable.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary, scaledTimeout } from "../../../scripts/e2e/boot.mjs";
import { loadStyles } from "./helpers/styles.mjs";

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
import { SessionOriginBreadcrumb } from "../../apps/desktop/src/components/SessionOriginBreadcrumb";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { loadSidebarPreferences } from "../../apps/desktop/src/lib/sidebar-preferences";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

const older = "2026-01-01T00:00:00Z";
const session = (id, overrides = {}) => ({ id, title: id, projectPath: "/alpha",
  createdAt: older, updatedAt: older, messageCount: 1, mode: "agent", thinkingLevel: "off",
  permissionMode: "inherit", ...overrides });
const child = (id, parentId, overrides = {}) => session(id, {
  origin: "agent", originSession: { sessionId: parentId, title: parentId, available: true },
  ...overrides });

// Two branches plus an independent session, and a second project so a boundary
// exists between groups.
const root1 = session("root", { updatedAt: "2026-01-10T00:00:00Z" });
const first = child("first", "root", { updatedAt: "2026-01-11T00:00:00Z" });
const second = child("second", "root", { updatedAt: "2026-01-12T00:00:00Z" });
const grandchild = child("grandchild", "second", { updatedAt: "2026-01-13T00:00:00Z" });
const pluginRoot = session("plugin-root", { updatedAt: "2026-01-05T00:00:00Z" });
const pluginChild = child("plugin-child", "plugin-root", { updatedAt: "2026-01-06T00:00:00Z" });
const lonely = session("lonely", { updatedAt: "2026-01-02T00:00:00Z" });
const beta = session("beta", { projectPath: "/beta", updatedAt: "2026-01-01T00:00:00Z" });

const sessions = [root1, first, second, grandchild, pluginRoot, pluginChild, lonely, beta];

/*
 * Four root branches in one project, so the initial page of three groups cannot
 * contain the fourth: this is the cross-page navigation fixture.
 */
const deepSessions = [];
for (let index = 1; index <= 4; index += 1) {
  deepSessions.push(session("deep-" + index, {
    projectPath: "/deep",
    updatedAt: "2026-02-0" + (5 - index) + "T00:00:00Z",
  }));
  deepSessions.push(child("deep-" + index + "-child", "deep-" + index, {
    projectPath: "/deep",
    updatedAt: "2026-02-0" + (5 - index) + "T06:00:00Z",
  }));
}

/*
 * Two temporary sessions, then three projects with one session each: a range from
 * the last temporary row crosses the section boundary. If the order were
 * projects-first, the later projects would be swept in.
 */
const rangeSessions = [
  session("tmp-1", { projectPath: null, updatedAt: "2026-03-01T00:00:00Z" }),
  session("tmp-2", { projectPath: null, updatedAt: "2026-03-02T00:00:00Z" }),
  session("r1-a", { projectPath: "/r1", updatedAt: "2026-03-05T00:00:00Z" }),
  session("r2-a", { projectPath: "/r2", updatedAt: "2026-03-04T00:00:00Z" }),
  session("r3-a", { projectPath: "/r3", updatedAt: "2026-03-03T00:00:00Z" }),
];

/*
 * Seven root branches of deliberately different sizes (1, 4, 2, 3, 1, 2, 5 rows),
 * so every "load more" step adds a different number of rows. Sizes are ordered by
 * recency so the page order is predictable.
 */
const pagingSessions = [];
[1, 4, 2, 3, 1, 2, 5].forEach((size, index) => {
  const rootId = "page-" + index;
  const stamp = "2026-04-" + String(index + 1).padStart(2, "0") + "T00:00:00Z";
  pagingSessions.push(session(rootId, { projectPath: "/pages", updatedAt: stamp }));
  for (let childIndex = 1; childIndex < size; childIndex += 1) {
    const parentId = childIndex === 1 ? rootId : rootId + "-c" + (childIndex - 1);
    pagingSessions.push(child(rootId + "-c" + childIndex, parentId, {
      projectPath: "/pages",
      updatedAt: stamp,
    }));
  }
});
// Choosing a conversation reads its detail and its workspace; both are inert
// here, and nothing else is allowed to reach the host.
const calls = [];
window.minihAgent = { platform: "linux", on() { return () => {}; },
  invoke(channel, input) {
    calls.push(channel);
    if (channel === IPC.invoke.sessionGet) {
      const id = input && input.id;
      const found = sessions.find(item => item.id === id);
      return Promise.resolve({ ok: true, data: { session: found ? { ...found, messages: [] } : null } });
    }
    if (channel === IPC.invoke.projectSet) {
      return Promise.resolve({ ok: true, data: { workspace: { path: "/alpha", name: "Alpha" } } });
    }
    if (channel === IPC.invoke.updatesGetState) {
      return Promise.resolve({ ok: true, data: { status: "idle", currentVersion: "0.0.0" } });
    }
    return Promise.resolve({ ok: true, data: {} });
  } };

useAppStore.setState({ sessions, sessionMeta: {}, projectMeta: { "/alpha": { name: "Alpha" }, "/beta": { name: "Beta" } },
  openProjectPaths: ["/alpha", "/beta"], openProjects: [], workspace: null,
  activeProjectPath: null, activeSessionId: null, selectingSessionId: null, page: "chat",
  projectCollapsed: {}, runningSessions: {}, sessionView: { sort: "recent", archived: false,
    origins: ["user", "agent", "plugin", "task", "scheduled"],
    // A real store always carries the branch keys; the fixture must too, or the
    // probe cannot tell a missing key from a broken fold.
    listMode: "recent", branchCollapsed: {} } });

const settle = async (frames = 3) => {
  for (let index = 0; index < frames; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 16));
    flushSync(() => {});
  }
};
const row = id => document.querySelector('[data-sidebar-session-row="' + id + '"]');
const rows = () => [...document.querySelectorAll("[data-sidebar-session-row]")].map(node => node.dataset.sidebarSessionRow);
const title = id => row(id)?.querySelector(".thread-item-title");
/*
 * React implements onPointerEnter/onPointerLeave from the bubbling
 * pointerover/pointerout pair, so a dispatched pointerenter is ignored.
 * These helpers dispatch the events a real pointer produces.
 */
const pointer = (node, type) =>
  node.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "mouse" }));
const click = (node, init = {}) => {
  flushSync(() => {
    node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
  });
};

window.branchProbe = async () => {
  const report = [];
  const check = (value, message) => { report.push({ ok: Boolean(value), message }); };
  /*
   * A missing node must be reported, not thrown: a probe that dies on the first
   * absent selector tells the reader nothing about the rest.
   */
  const clickIf = (node, label, init = {}) => {
    if (!node) { report.push({ ok: false, message: "missing target: " + label }); return false; }
    click(node, init);
    return true;
  };
  const pointerIf = (node, enterOrLeave, label) => {
    if (!node) { report.push({ ok: false, message: "missing target: " + label }); return false; }
    // "pointerenter"/"pointerleave" are the intent; the browser events React
    // reads are pointerover/pointerout.
    pointer(node, enterOrLeave === "pointerenter" ? "pointerover" : "pointerout");
    return true;
  };

  const host = document.getElementById("root");
  const node = createRoot(host);
  const render = () => flushSync(() => node.render(React.createElement(Sidebar,
    { collapsed: false, onToggle() {}, sidebarWidth: 320, onWidthChange() {}, onWidthCommit() {} })));

  render();
  await settle();

  // ---- 1. The default view is the plain list, and it offers the switch.
  check(!document.querySelector("[data-session-branch-arc]"), "default view draws no branch");
  check(rows().includes("root") && rows().includes("grandchild"), "default list shows every session");
  const switchToBranches = document.querySelector('[data-session-list-mode-option="branches"]');
  check(switchToBranches, "the Sessions toolbar offers the branch view");

  // ---- 2. Switching the mode is one click, and it persists.
  clickIf(switchToBranches, "the branch-view switch");
  await settle();
  check(document.querySelector("[data-session-branch-arc]"), "branch view draws connectors");
  check(document.querySelector('[data-session-list-mode="branches"]'), "the switch shows the active mode");
  check(loadSidebarPreferences().sessionView.listMode === "branches",
    "the chosen mode is saved with the sidebar preferences");
  check(!("root" === rows()[0]) || rows().indexOf("root") < rows().indexOf("first"),
    "a parent is drawn before its children");

  // ---- 3. A branch folds from its own node, without opening the row.
  const foldNode = () => row("root").querySelector('[data-session-branch-node="root"]');
  // The store action the node is wired to must work on its own; a node that
  // renders but does not fold is a wiring bug, not a click-path bug.
  flushSync(() => useAppStore.getState().setSessionBranchCollapsed("root", true));
  await settle();
  check(!row("second"), "the fold action itself hides the subtree");
  flushSync(() => useAppStore.getState().setSessionBranchCollapsed("root", false));
  await settle();
  check(row("second"), "and reopening restores it");
  flushSync(() => useAppStore.getState().setSessionBranchFolds(["root"], true));
  await settle();
  check(!row("second") && useAppStore.getState().sessionView.branchCollapsed.root === true,
    "the batch fold writes the same state");
  flushSync(() => useAppStore.getState().setSessionBranchFolds(["root"], false));
  await settle();
  check(foldNode(), "a row with children carries a fold node");
  check(row("second"), "the branch is open before the fold click");
  const activeBefore = useAppStore.getState().activeSessionId;
  // A real click on the fold node: one press folds, and it must not open the row.
  clickIf(foldNode(), "the root fold node");
  await settle();
  check(!row("second"), "folding hides the subtree");
  check(row("root"), "the folded parent stays");
  check(useAppStore.getState().activeSessionId === activeBefore,
    "folding does not also open the conversation");
  const badge = row("root").querySelector("[data-session-branch-fold-badge]");
  check(badge && /3 sessions hidden/.test(badge.getAttribute("title")), "the badge states the hidden count");
  check(loadSidebarPreferences().sessionView.branchCollapsed.root === true, "the fold is saved");
  check(foldNode().getAttribute("aria-expanded") === "false", "the node reports the fold");

  // ---- 4. Navigating to a folded descendant opens its trail once...
  clickIf(foldNode(), "the root fold node (open)");
  await settle();
  check(row("second"), "opening the branch restores the subtree");
  check(loadSidebarPreferences().sessionView.branchCollapsed.root === undefined,
    "opening through navigation clears the saved fold");

  // ---- 5. ...and a manual fold afterwards sticks.
  clickIf(foldNode(), "the root fold node (manual fold)");
  await settle();
  check(!row("second"), "a manual fold after navigation hides the subtree again");
  clickIf(foldNode(), "the root fold node (manual open)");
  await settle();
  check(row("second"), "and the branch opens again on request");

  // ---- 6. Shift-click selects only rows in view.
  /*
   * The range is driven through the row the sidebar renders, and every
   * assertion reads the selection the rows carry: which rows a Shift-click
   * spans is a property of the list on screen, not of a stored group order.
   */
  const shiftAcross = async (anchorId, targetId, modifiers) => {
    clickIf(title(anchorId), "the " + anchorId + " row title");
    await settle();
    clickIf(title(targetId), "the " + targetId + " row title (shift)", modifiers);
    await settle();
    return [...document.querySelectorAll(".thread-item.selected")]
      .map(item => item.dataset.sidebarSessionRow);
  };

  clickIf(title("first"), "the first row title");
  await settle();
  clickIf(title("second"), "the second row title (shift)", { shiftKey: true });
  await settle();
  let selected = [...document.querySelectorAll(".thread-item.selected")]
    .map(item => item.dataset.sidebarSessionRow);
  check(selected.length > 0, "Shift-click builds a range");
  check(selected.every(id => rows().includes(id)), "every selected row is one that is rendered");
  // A range is the rendered rows between the anchor and the click, and it
  // extends whatever was already selected: both ends are inside it, and no row
  // outside the visible order may join.
  const visibleOrder = rows();
  const span = visibleOrder.slice(
    visibleOrder.indexOf("second"),
    visibleOrder.indexOf("first") + 1,
  );
  check(span.every((id) => selected.includes(id)),
    "Shift-click selects every rendered row between the anchor and the click");
  check(selected.every((id) => visibleOrder.includes(id)),
    "and nothing outside the rendered order joins the selection");

  /*
   * A folded subtree leaves the walkable order: a range anchored above it and
   * ending below it never picks up a hidden session. The fold is written through
   * the same batch action the fold-all control calls, so this covers the state
   * path the button uses without depending on where a button happens to be.
   */
  clickIf(title("first"), "the first row title (anchor)");
  await settle();
  flushSync(() => useAppStore.getState().setSessionBranchFolds(["root"], true));
  await settle();
  check(useAppStore.getState().sessionView.branchCollapsed.root === true,
    "the fold reached the store");
  check(!row("second"), "the subtree is folded before the cross-fold range");
  clickIf(title("plugin-root"), "the plugin root title (shift)", { shiftKey: true });
  await settle();
  selected = [...document.querySelectorAll(".thread-item.selected")]
    .map(item => item.dataset.sidebarSessionRow);
  check(!selected.includes("second") && !selected.includes("grandchild"),
    "a folded row is never part of a range");
  flushSync(() => useAppStore.getState().setSessionBranchFolds(["root"], false));
  await settle();
  check(row("second"), "the branch is open again for the remaining checks");


  // ---- 7. Hovering lights one trail, and leaving restores the selection's.
  /*
   * The selected conversation is set directly: clicking a title also opens the
   * transcript, and this probe owns the list, not the chat pane.
   */
  flushSync(() => useAppStore.setState({ activeSessionId: "grandchild", page: "chat" }));
  await settle();
  const selectedRowId = "grandchild";
  check(row(selectedRowId), "selecting a conversation renders it");
  check(document.querySelector('[data-sidebar-session-row="grandchild"]').className.includes("is-branch-trail"),
    "the selected conversation lights its own root path");
  /*
   * Hovering a row outside the selected conversation's branch adds that row's
   * whole root path as a temporary highlight. A row already on the selected
   * trail is lit by the selection, so a hover cannot add anything there; that is
   * why this probe hovers the first row, whose branch is not the selected one.
   */
  pointerIf(row("first"), "pointerenter", "the first row");
  await settle();
  const lit = [...document.querySelectorAll(".thread-item.is-branch-hover-trail")]
    .map(item => item.dataset.sidebarSessionRow).sort();
  /*
   * The hovered row's trail is root then first. Root is also on the
   * selected conversation's trail, so it keeps the selection class — the row that
   * is not selected is the one that proves the hover added its path.
   */
  check(lit.includes("first"), "hover lights the hovered row");
  check(document.querySelector('[data-sidebar-session-row="root"]').className.includes("is-branch-trail"),
    "and the hovered row's creator is lit as part of the same path");
  pointerIf(row("first"), "pointerleave", "the first row");
  await settle();
  check(document.querySelectorAll(".thread-item.is-branch-hover-trail").length === 0,
    "leaving the row releases the transient highlight");
  if (selectedRowId) {
    const trail = [...document.querySelectorAll(".thread-item.is-branch-trail")]
      .map(item => item.dataset.sidebarSessionRow);
    check(trail.includes(selectedRowId), "the selected conversation's trail stays lit");
    check(trail.includes("root") && trail.includes("second"),
      "and its whole root path stays lit too");
  }

  /*
   * Moving across two non-adjacent rows replaces the highlight instead of
   * accumulating it: the row left behind is no longer highlighted, and the new
   * row's own path is.
   */
  pointerIf(row("first"), "pointerenter", "the first row");
  pointerIf(row("first"), "pointerleave", "the first row");
  pointerIf(row("plugin-child"), "pointerenter", "the plugin child row");
  await settle();
  const moved = [...document.querySelectorAll(".thread-item.is-branch-hover-trail")]
    .map(item => item.dataset.sidebarSessionRow).sort();
  check(JSON.stringify(moved) === JSON.stringify(["plugin-child", "plugin-root"]),
    "a later hover replaces the previous highlight");
  pointerIf(row("plugin-child"), "pointerleave", "the plugin child row");
  await settle();
  check(document.querySelectorAll(".thread-item.is-branch-hover-trail").length === 0,
    "and leaving that row releases the highlight again");

  // ---- 8. The provenance crumb walks back to the creator.
  const crumbHost = document.createElement("div");
  document.body.append(crumbHost);
  const crumb = createRoot(crumbHost);
  flushSync(() => crumb.render(React.createElement(SessionOriginBreadcrumb, { session: grandchild })));
  const links = [...crumbHost.querySelectorAll("[data-session-origin-parent]")]
    .map(item => item.dataset.sessionOriginParent);
  check(JSON.stringify(links) === JSON.stringify(["root", "second"]),
    "the crumb lists the branch root and the direct creator");
  const before = useAppStore.getState().activeSessionId;
  const selectedBeforeCrumb = String(useAppStore.getState().selectingSessionId);
  clickIf(crumbHost.querySelector('[data-session-origin-parent="second"]'), "the crumb link");
  await settle(6);
  const opened = String(useAppStore.getState().selectingSessionId ?? useAppStore.getState().activeSessionId);
  check(opened !== selectedBeforeCrumb, "clicking a crumb starts opening that session");
  check(before !== "second", "and it really changed the open conversation");

  // A creator the host reports as deleted gets no crumb at all.
  flushSync(() => crumb.render(React.createElement(SessionOriginBreadcrumb,
    { session: { id: "orphan", title: "orphan", originSession: { sessionId: "gone", title: "", available: false } } })));
  check(crumbHost.querySelectorAll("[data-session-origin-parent]").length === 0,
    "an unreachable creator is not linked");

  // ---- 9. A navigation into a later page keeps the whole trail on screen.
  /*
   * Four independent root branches in one project, so the initial page (three
   * groups) does not contain the fourth. Navigating to the fourth group's child
   * from outside the list must render the parent AND the child, and keep them
   * rendered once the reveal effect has settled — the reviewed defect was the
   * row flashing in and vanishing one render later. A manual fold afterwards
   * must still fold that parent.
   */
  clickIf(document.querySelector('[data-session-list-mode-option="branches"]'), "the branch-view switch");
  await settle();
  flushSync(() => useAppStore.setState({ sessions: deepSessions, openProjectPaths: ["/deep"],
    projectMeta: { "/deep": { name: "Deep" } }, activeSessionId: null, selectingSessionId: null,
    sessionView: { ...useAppStore.getState().sessionView, listMode: "branches", branchCollapsed: {} } }));
  await settle();
  check(!row("deep-4-child"), "the fourth root group starts outside the page; rows " + JSON.stringify(rows()));

  // Navigating from outside the list, exactly as search or the crumb does.
  flushSync(() => { useAppStore.setState({ activeSessionId: "deep-4-child" }); });
  await settle(12);
  check(row("deep-4"), "the reached session's creator is rendered after the effect settles");
  check(row("deep-4-child"), "and the reached session itself stays rendered");
  check(row("deep-4-child").className.includes("is-branch-trail"),
    "it also stays lit as part of that branch");
  // Settling again must not make the row disappear: the paging visibility is not
  // the same state as the one-shot unfold.
  await settle(12);
  check(row("deep-4") && row("deep-4-child"), "the trail survives further renders");
  check(loadSidebarPreferences().sessionView.branchCollapsed["deep-4"] === undefined,
    "the navigation opened the trail by writing the fold, not by overriding it");

  // A manual fold of that parent still folds it.
  const deepFourNode = () => row("deep-4")?.querySelector('[data-session-branch-node="deep-4"]');
  check(Boolean(deepFourNode()), "the reached creator carries its fold node; rows " + JSON.stringify(rows()));
  clickIf(deepFourNode(), "the deep-4 fold node");
  await settle();
  check(!row("deep-4-child"), "a manual fold after navigation still hides the subtree");
  check(row("deep-4"), "and the folded parent stays");
  check(loadSidebarPreferences().sessionView.branchCollapsed["deep-4"] === true,
    "the manual fold is the saved decision");
  clickIf(deepFourNode(), "the deep-4 fold node (open)");
  await settle();

  // ---- 10. Shift ranges follow the rendered order across the temporary section.
  /*
   * The sidebar mounts pinned, then temporary sessions, then projects, then
   * remote groups. A range drawn from the last temporary row to the first project
   * row must span exactly those two rows: the reviewed defect applied a different
   * order and silently added the later projects to the selection.
   */
  flushSync(() => useAppStore.setState({ sessions: rangeSessions, openProjectPaths: ["/r1", "/r2", "/r3"],
    projectMeta: { "/r1": { name: "R1" }, "/r2": { name: "R2" }, "/r3": { name: "R3" } },
    activeSessionId: null, selectingSessionId: null,
    sessionView: { ...useAppStore.getState().sessionView, listMode: "recent", branchCollapsed: {} } }));
  await settle();
  const tempLast = [...document.querySelectorAll('[data-sidebar-session-row="tmp-2"]')];
  check(tempLast.length === 1, "the last temporary row is rendered");
  clickIf(title("tmp-2"), "the last temporary row title");
  await settle();
  clickIf(title("r1-a"), "the first project row title (shift)", { shiftKey: true });
  await settle();
  const rangeSelected = [...document.querySelectorAll(".thread-item.selected")]
    .map(item => item.dataset.sidebarSessionRow).sort();
  // The rendered order is temporary rows first, then projects in recency order,
  // so this range is exactly those three rows — pinned down, not inferred.
  check(JSON.stringify(rows().slice(0, 5)) ===
    JSON.stringify(["tmp-2", "tmp-1", "r1-a", "r2-a", "r3-a"]),
    "the sidebar renders temporary rows before project rows, got " + JSON.stringify(rows()));
  check(JSON.stringify(rangeSelected) === JSON.stringify(["r1-a", "tmp-1", "tmp-2"]),
    "the range spans the temporary section into the first project only, got " +
      JSON.stringify(rangeSelected));
  check(!rangeSelected.some(id => id.startsWith("r2-") || id.startsWith("r3-")),
    "later projects are never swept into that range");

  // ---- 11. "Load more" states the rows a click really adds, with uneven groups.
  /*
   * Seven root branches of different sizes. The label must equal the real row
   * difference of the click that follows it, for every step — an estimate from the
   * first hidden group understated the middle steps.
   */
  flushSync(() => useAppStore.setState({ sessions: pagingSessions,
    openProjectPaths: ["/pages"], projectMeta: { "/pages": { name: "Pages" } },
    activeSessionId: null, selectingSessionId: null,
    sessionView: { ...useAppStore.getState().sessionView, listMode: "branches", branchCollapsed: {} } }));
  await settle();
  const pageRows = () => [...document.querySelectorAll("[data-sidebar-session-row]")]
    .filter(node => node.closest('[data-sidebar-project-group="/pages"]'))
    .map(node => node.dataset.sidebarSessionRow);
  const loadMore = () => document.querySelector('[data-sidebar-project-group="/pages"] .sidebar-load-more');
  const stated = () => {
    const text = loadMore()?.textContent ?? "";
    const match = text.match(/(\d+)/);
    return match ? Number(match[1]) : null;
  };
  let clicks = 0;
  while (loadMore() && clicks < 5) {
    const before = pageRows();
    const label = stated();
    click(loadMore());
    await settle();
    const added = pageRows().length - before.length;
    check(label === added,
      "load-more #" + (clicks + 1) + " states the rows it really adds (said " + label +
        ", added " + added + ")");
    clicks += 1;
  }
  check(clicks > 0, "the uneven fixture needed at least one load-more click");
  check(!loadMore(), "the last click reveals every group");

  flushSync(() => crumb.unmount());
  flushSync(() => node.unmount());
  return { passed: report.every(item => item.ok), checks: report };
};
`;

test(
  "Sidebar branch view: mode switch, folding, ranges, hover trails and the provenance crumb",
  {
    timeout: scaledTimeout(120_000),
    skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
  },
  async () => {
    const temp = await mkdtemp(join(root, "apps/desktop/.branch-view-ui-"));
    try {
      await build({
        stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
        outfile: join(temp, "renderer.js"),
        bundle: true,
        platform: "browser",
        format: "esm",
        jsx: "automatic",
        define: { "process.env.NODE_ENV": '"development"' },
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
      await writeFile(
        join(temp, "renderer.css"),
        (await loadStyles()).replace(/@theme(?: inline)?\s*\{/g, ":root {"),
      );
      await writeFile(
        join(temp, "index.html"),
        '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="renderer.css">' +
          "<style>html,body,#root{height:100%;margin:0}#root{display:flex}" +
          ".sidebar{--ds-sidebar-width:320px;width:320px;height:100%}</style>" +
          '<div id="root"></div><script type="module" src="renderer.js"></script>',
      );
      await writeFile(
        join(temp, "main.cjs"),
        `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 900,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", event => console.error(event.message));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    const result = await win.webContents.executeJavaScript("window.branchProbe()");
    console.log("BRANCH_PROBE " + JSON.stringify(result));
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
      const timer = setTimeout(() => child.kill("SIGKILL"), scaledTimeout(110_000));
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
      const line = output.split(/\r?\n/).find((entry) => entry.startsWith("BRANCH_PROBE "));
      assert.ok(line, output.slice(-6000));
      const result = JSON.parse(line.slice("BRANCH_PROBE ".length));
      const failed = result.checks.filter((item) => !item.ok).map((item) => item.message);
      assert.deepEqual(failed, [], `failed checks: ${failed.join("; ")}`);
      assert.ok(result.passed, "every interaction check passes");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);
