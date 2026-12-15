/**
 * Sidebar branch view, rendered from the real store.
 *
 * The pure rules live in sidebar-session-graph.test.mjs; this renders the real
 * Sidebar because what matters here is a render condition: which rows appear,
 * where the connector, fold node and compact statistics land, what a folded row
 * announces, and how the single-icon view switch and the project header behave.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@minih-agent/i18n";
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
    await i18n.init({
      lng: "en",
      keySeparator: false,
      resources: { en: { translation: flattenCatalog(catalogs.en) } },
      interpolation: { escapeValue: false },
    });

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
    // An independent row in the same project, with no creator and no children.
    const lonely = session("lonely", { updatedAt: "2026-01-01T12:00:00.000Z" });

    const seed = {
      sessions: [root, first, second, grandchild, otherProject, lonely],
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
      sessionOutcomes: {},
      pendingPermissions: {},
      pendingAsks: {},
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

    // The default view is the plain list: no connectors, and the same rows in
    // the same order as before this feature existed.
    const plain = render();
    assert.ok(!plain.includes("data-session-branch-arc"), "the default view has no connectors");
    assert.ok(!plain.includes("data-session-branch-node"), "the default view has no fold nodes");
    assert.deepEqual(rows(plain).sort(), [
      "elsewhere-child",
      "first",
      "grandchild",
      "lonely",
      "root",
      "second",
    ]);
    // The single-icon switch lives in the Projects toolbar and is not pressed
    // while the plain list is the active view.
    assert.match(plain, /data-session-list-mode="recent"/);
    assert.match(plain, /data-session-list-mode-toggle="true"[^>]*aria-pressed="false"/);
    assert.match(plain, /aria-label="Switch to branch view"/);
    assert.ok(
      plain.indexOf('data-sidebar-section="projects"') <
        plain.indexOf('data-session-list-mode-toggle="true"'),
      "the mode toggle sits in the Projects toolbar",
    );
    // The Sessions toolbar no longer carries a two-item text capsule.
    assert.doesNotMatch(plain, /data-session-list-mode-option=/);
    assert.doesNotMatch(plain, /sidebar-session-mode /);

    const branches = render({ listMode: "branches" });
    assert.match(branches, /data-session-list-mode="branches"/);
    assert.match(branches, /aria-pressed="true"/);
    assert.match(branches, /aria-label="Switch to recent sessions"/);
    // Branch mode starts folded (D1): only roots render, each with its compact
    // descendant statistic and no old per-project statistics toolbar row.
    assert.deepEqual(rows(branches).sort(), [
      "elsewhere-child",
      "lonely",
      "root",
      "second",
      "first",
      "grandchild",
    ].filter((id) => !["second", "first", "grandchild"].includes(id)).sort());
    assert.ok(!branches.includes("sidebar-branch-toolbar"), "no separate branch toolbar row");
    const countMatch = branches.match(/data-sidebar-branch-count="(\d+)"/);
    assert.ok(countMatch, "compact count sits in the header");
    assert.equal(countMatch[1], "5", "count states every branch node even while folded");
    assert.match(branches, /data-action="toggle-branch-fold-all"/);
    assert.match(branches, /Expand all branches/);

    // The root folds by default and carries a fold node; its compact statistic
    // shows total descendants, with running mixed in.
    const rootFolded = rowHtml(branches, "root");
    assert.ok(rootFolded.includes('data-session-branch-node="root"'));
    assert.match(rootFolded, /class="session-branch-node is-folded"/);
    assert.match(rootFolded, /aria-expanded="false"/);
    assert.match(rootFolded, /data-branch-descendants="3"/);
    assert.match(rootFolded, /data-branch-running="1"/);
    assert.match(rootFolded, /data-branch-badge-kind="running"/);
    assert.match(rootFolded, /1 running · 3 total/);
    // Complete statistics stay in the hover/ARIA label.
    assert.match(rootFolded, /3 sessions hidden, 1 running/);
    // Independent rows draw no node, no line and no statistic.
    const lonelyRow = rowHtml(branches, "lonely");
    assert.ok(!lonelyRow.includes("data-session-branch-node"));
    assert.ok(!lonelyRow.includes("data-session-branch-leaf"));
    assert.ok(!lonelyRow.includes("data-session-branch-arc"));
    assert.ok(!lonelyRow.includes("data-session-branch-fold-badge"));
    // The foreign creator's session is a root here and draws no arc.
    assert.match(rowHtml(branches, "elsewhere-child"), /data-sidebar-branch-root="true"/);
    assert.ok(!rowHtml(branches, "elsewhere-child").includes("data-session-branch-arc"));

    // Explicit expansion shows parent before children, siblings by recent
    // activity, one 14px indent step, and the compact three-child page.
    const expanded = render({
      listMode: "branches",
      branchExpanded: { root: true, second: true },
    });
    const alphaOrder = rows(expanded).filter((id) => id !== "elsewhere-child" && id !== "lonely");
    assert.deepEqual(alphaOrder, ["root", "second", "grandchild", "first"]);
    // A linked leaf draws its 5px solid dot and incoming arc; its parent's tail
    // and the continuing ancestor lanes are separate continuous segments.
    const firstLeaf = rowHtml(expanded, "first");
    assert.ok(firstLeaf.includes("data-session-branch-leaf=\"first\""));
    assert.ok(firstLeaf.includes('data-session-branch-arc="first"'));
    assert.ok(!firstLeaf.includes("data-session-branch-node"));
    assert.match(rowHtml(expanded, "root"), /data-session-branch-tail="root"/);
    assert.match(rowHtml(expanded, "second"), /data-session-branch-lane="0"/);
    assert.match(rowHtml(expanded, "first"), /--session-branch-gutter:\d+px/);
    assert.match(rowHtml(expanded, "first"), /data-session-branch-arc="first"/);
    assert.match(rowHtml(expanded, "second"), /data-session-branch-node="second"/);
    assert.match(rowHtml(expanded, "second"), /class="session-branch-node is-expanded"/);
    // No inline branch palette tone survives: the stylesheet owns neutral gray.
    assert.ok(!expanded.includes("--session-branch-tone"));

    // A manual fold beats an expanded entry and keeps its descendant statistic.
    const manuallyFolded = render({
      listMode: "branches",
      branchExpanded: { root: true, second: true },
      branchCollapsed: { root: true },
    });
    assert.deepEqual(rows(manuallyFolded).filter((id) => id !== "elsewhere-child" && id !== "lonely"), ["root"]);
    assert.match(rowHtml(manuallyFolded, "root"), /aria-expanded="false"/);
    assert.match(rowHtml(manuallyFolded, "root"), /data-branch-descendants="3"/);

    // Child paging: a parent with 32 direct children shows the first three and
    // one trailing action row stating the 29 hidden ones; the action is not a
    // session row and stays out of `data-sidebar-session-row`.
    const manyRoot = session("many-root", { updatedAt: "2026-01-10T00:00:00.000Z" });
    const manyChildren = Array.from({ length: 32 }, (_, index) =>
      child(`many-${String(index + 1).padStart(2, "0")}`, "many-root", {
        updatedAt: `2026-01-${String(11 + (index % 10)).padStart(2, "0")}T00:00:00.000Z`,
      }),
    );
    const pagingSeed = {
      ...seed,
      sessions: [manyRoot, ...manyChildren],
      openProjectPaths: ["/alpha"],
      projectMeta: { "/alpha": { name: "Alpha" } },
      runningSessions: {},
    };
    Object.assign(useAppStore.getInitialState(), pagingSeed, {
      sessionView: {
        ...seed.sessionView,
        listMode: "branches",
        branchExpanded: { "many-root": true },
      },
    });
    const pagedHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Sidebar, {
          collapsed: false,
          onToggle() {},
          sidebarWidth: 443,
          onWidthChange() {},
          onWidthCommit() {},
        }),
      ),
    );
    const pagedRows = rows(pagedHtml);
    assert.equal(pagedRows.length, 4, "parent + three visible direct children");
    assert.ok(pagedRows[0] === "many-root");
    assert.match(pagedHtml, /data-session-branch-more="many-root"/);
    assert.match(pagedHtml, /29 more sub-sessions/);
    assert.match(pagedHtml, /data-session-branch-show-all="many-root"/);
    assert.match(pagedHtml, /Show all 32 direct sub-sessions/);
    assert.equal(
      pagedRows.filter((id) => id.startsWith("many-") && id !== "many-root").length,
      3,
      "only three direct children render by default",
    );

    // A pending descendant outranks a running one in the compact statistic,
    // while the hover/ARIA label retains both counts and breaks down pending
    // versus failed attention when both exist.
    Object.assign(useAppStore.getInitialState(), seed, {
      pendingPermissions: { first: [{ id: "p1" }] },
      sessionOutcomes: { second: "failed" },
      sessionView: { ...seed.sessionView, listMode: "branches" },
    });
    const attentionHtml = renderToStaticMarkup(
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
    const attentionRow = rowHtml(attentionHtml, "root");
    assert.match(attentionRow, /data-branch-attention="2"/);
    assert.match(attentionRow, /data-branch-running="1"/);
    assert.match(attentionRow, /data-branch-badge-kind="attention"/);
    assert.match(attentionRow, /2 attention · 3 total/);
    assert.match(
      attentionRow,
      /3 sessions hidden, 1 awaiting input, 1 failed, 1 running/,
    );

    // Branch links already draw the creator edge: a plain linked Agent row
    // hides its redundant Agent word, while a delegated role keeps its tag and
    // plugin/task/scheduled origins keep theirs. The tooltip still names source
    // and role.
    const originRoot = session("origin-root", { updatedAt: "2026-01-20T00:00:00.000Z" });
    const plainAgent = child("plain-agent", "origin-root", { updatedAt: "2026-01-24T00:00:00.000Z" });
    const roleAgent = child("role-agent", "origin-root", {
      updatedAt: "2026-01-23T00:00:00.000Z",
      agentName: "fixer",
    });
    const pluginAgent = child("plugin-agent", "origin-root", {
      updatedAt: "2026-01-22T00:00:00.000Z",
      origin: "plugin",
    });
    Object.assign(useAppStore.getInitialState(), seed, {
      sessions: [originRoot, plainAgent, roleAgent, pluginAgent],
      openProjectPaths: ["/alpha"],
      projectMeta: { "/alpha": { name: "Alpha" } },
      runningSessions: {},
      pendingPermissions: {},
      pendingAsks: {},
      sessionOutcomes: {},
      sessionView: {
        ...seed.sessionView,
        listMode: "branches",
        branchExpanded: { "origin-root": true },
      },
    });
    const originHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Sidebar, {
          collapsed: false,
          onToggle() {},
          sidebarWidth: 443,
          onWidthChange() {},
          onWidthCommit() {},
        }),
      ),
    );
    const plainAgentRow = rowHtml(originHtml, "plain-agent");
    assert.ok(!plainAgentRow.includes('data-origin="agent"'), "a linked plain Agent row hides its redundant tag");
    assert.ok(plainAgentRow.includes('data-session-branch-arc="plain-agent"'), "the connector still shows provenance");
    const roleAgentRow = rowHtml(originHtml, "role-agent");
    assert.match(roleAgentRow, /data-origin="agent"/);
    assert.match(roleAgentRow, />Agent<\/span>/);
    assert.match(roleAgentRow, /Dispatched by .origin-root. · fixer/);
    assert.match(rowHtml(originHtml, "plugin-agent"), /data-origin="plugin"/);
  } finally {
    if (previousDocument) globalThis.document = previousDocument;
    else delete globalThis.document;
    await server.close();
  }
});
