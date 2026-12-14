/**
 * Sidebar branch view, rendered from the real store.
 *
 * The pure rules live in sidebar-session-graph.test.mjs; this renders the real
 * Sidebar because what matters here is a render condition: which rows appear,
 * where the connector and fold node land, what a folded row announces, and
 * whether the view switch keeps the plain list as the default.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@minih-agent/i18n";
import { createServer } from "vite";

const OLDER = "2026-01-01T00:00:00.000Z";

function session(id, overrides = {}) {
  return {
    id,
    title: id,
    projectPath: "/alpha",
    createdAt: OLDER,
    updatedAt: OLDER,
    messageCount: 1,
    mode: "agent",
    thinkingLevel: "off",
    permissionMode: "inherit",
    ...overrides,
  };
}

function child(id, parentId, overrides = {}) {
  return session(id, {
    origin: "agent",
    originSession: { sessionId: parentId, title: parentId, available: true },
    ...overrides,
  });
}

test("branch mode draws the creation tree and keeps the plain list as the default", async () => {
  const previousDocument = globalThis.document;
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { Sidebar } = await server.ssrLoadModule("/src/components/Sidebar.tsx");
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });

    const root = session("root", { updatedAt: "2026-01-02T00:00:00.000Z" });
    const first = child("first", "root", { updatedAt: "2026-01-03T00:00:00.000Z" });
    const second = child("second", "root", { updatedAt: "2026-01-04T00:00:00.000Z" });
    const grandchild = child("grandchild", "second", {
      updatedAt: "2026-01-05T00:00:00.000Z",
    });
    // A creator in another project: this row stays a root here and draws no arc.
    const otherProject = child("elsewhere-child", "beta-root", {
      projectPath: "/beta",
    });

    const seed = {
      sessions: [root, first, second, grandchild, otherProject],
      sessionMeta: {},
      projectMeta: { "/alpha": { name: "Alpha" }, "/beta": { name: "Beta" } },
      openProjectPaths: ["/alpha", "/beta"],
      openProjects: [],
      workspace: null,
      activeProjectPath: null,
      activeSessionId: null,
      selectingSessionId: null,
      page: "chat",
      projectCollapsed: {},
      runningSessions: { grandchild: true },
      sessionView: {
        sort: "recent",
        archived: false,
        origins: ["user", "agent", "plugin", "task", "scheduled"],
      },
    };

    const render = (viewOverrides = {}) => {
      Object.assign(useAppStore.getInitialState(), seed, {
        sessionView: { ...seed.sessionView, ...viewOverrides },
      });
      globalThis.document = { documentElement: { dataset: { theme: "light" } } };
      return renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(Sidebar, {
            collapsed: false,
            onToggle() {},
            sidebarWidth: 275,
            onWidthChange() {},
            onWidthCommit() {},
          }),
        ),
      );
    };
    const rows = (html) =>
      [...html.matchAll(/data-sidebar-session-row="([^"]+)"/g)].map((match) => match[1]);
    const rowHtml = (html, id) => {
      const start = html.indexOf(`data-sidebar-session-row="${id}"`);
      assert.ok(start >= 0, `${id} is rendered`);
      const next = html.indexOf("data-sidebar-session-row=", start + 1);
      return html.slice(start, next === -1 ? undefined : next);
    };

    // The default view is the plain list: no connectors, no fold controls, and
    // the same rows in the same order as before this feature existed.
    const plain = render();
    assert.ok(!plain.includes("data-session-branch-arc"), "the default view has no connectors");
    assert.ok(!plain.includes("data-session-branch-node"), "the default view has no fold nodes");
    assert.deepEqual(rows(plain).sort(), [
      "elsewhere-child",
      "first",
      "grandchild",
      "root",
      "second",
    ]);
    // The switch exists in both views, with the plain list selected.
    assert.match(plain, /data-session-list-mode="recent"/);
    assert.match(plain, /data-session-list-mode-option="branches"/);

    const branches = render({ listMode: "branches" });
    // Parent before children, siblings by recent activity, and the child of a
    // foreign creator stays a root of its own project.
    const alphaOrder = rows(branches).filter((id) => id !== "elsewhere-child");
    assert.deepEqual(alphaOrder, ["root", "second", "grandchild", "first"]);
    assert.match(branches, /data-session-list-mode="branches"/);

    // Each creation level draws exactly one arc, in the group's tone, and the
    // root draws none.
    assert.ok(rowHtml(branches, "root").includes("has-branch"));
    assert.match(rowHtml(branches, "root"), /data-sidebar-branch-root="true"/);
    assert.ok(!rowHtml(branches, "root").includes("data-session-branch-arc"));
    // The root has children, so it carries a fold node; a leaf does not need one.
    assert.ok(!rowHtml(branches, "first").includes("data-session-branch-node"));
    for (const id of ["first", "second", "grandchild"]) {
      const row = rowHtml(branches, id);
      assert.ok(row.includes(`data-session-branch-arc="${id}"`), `${id} draws its arc`);
      assert.match(row, /--session-branch-tone:var\(--ds-branch-\d\)/);
      assert.match(row, /--session-branch-gutter:\d+px/);
    }
    // The foreign creator's session is an independent row here.
    assert.match(rowHtml(branches, "elsewhere-child"), /data-sidebar-branch-root="true"/);
    assert.ok(!rowHtml(branches, "elsewhere-child").includes("data-session-branch-arc"));

    // Fold controls appear only where a row has children in this project, and
    // the fold badge states how many sessions the fold hides.
    assert.ok(rowHtml(branches, "root").includes('data-session-branch-node="root"'));
    assert.ok(rowHtml(branches, "second").includes('data-session-branch-node="second"'));
    assert.ok(!rowHtml(branches, "grandchild").includes("data-session-branch-node"));
    assert.ok(!rowHtml(branches, "root").includes("session-branch-fold-badge"));

    const folded = render({ listMode: "branches", branchCollapsed: { root: true } });
    assert.deepEqual(rows(folded).filter((id) => id !== "elsewhere-child"), ["root"]);
    const foldedRow = rowHtml(folded, "root");
    assert.ok(foldedRow.includes('data-session-branch-fold-badge="root"'));
    assert.match(foldedRow, /class="session-branch-node is-folded"/);
    assert.match(foldedRow, /aria-expanded="false"/);
    // Three sessions are hidden inside this fold, and one of them is running.
    assert.match(foldedRow, /3 sessions hidden, 1 running/);
    // Fold-all is offered for this group; with the root's subtree folded but the
    // nested `second` branch still open, it offers to fold the rest.
    assert.match(folded, /data-action="toggle-branch-fold-all"/);
    assert.match(folded, /Collapse all branches/);
    const allFolded = render({
      listMode: "branches",
      branchCollapsed: { root: true, second: true },
    });
    assert.match(allFolded, /data-branch-all-folded="true"/);
    assert.match(allFolded, /Expand all branches/);
  } finally {
    if (previousDocument) globalThis.document = previousDocument;
    else delete globalThis.document;
    await server.close();
  }
});
