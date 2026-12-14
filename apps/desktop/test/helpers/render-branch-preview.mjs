/**
 * Render the sidebar branch view with the production stylesheet, into one static
 * HTML page for isolated visual review.
 *
 * This is a preview helper, not a test: it mounts the real Sidebar from the Vite
 * dev server (so the real components, i18n catalogs and store logic run), wraps
 * the markup in the shell classes the stylesheet expects, and inlines the built
 * `out/renderer` CSS so the result renders without a dev server or Electron.
 */
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { readdir } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

const root = fileURLToPath(new URL("../..", import.meta.url));
const outFile = process.argv[2];
if (!outFile) throw new Error("usage: render-branch-preview.mjs <output.html>");

const older = "2026-01-01T00:00:00.000Z";
const session = (id, overrides = {}) => ({
  id,
  title: id,
  messageCount: 4,
  mode: "agent",
  thinkingLevel: "off",
  permissionMode: "inherit",
  createdAt: older,
  updatedAt: older,
  ...overrides,
});
const child = (id, parentId, overrides = {}) =>
  session(id, {
    origin: "agent",
    originSession: { sessionId: parentId, title: parentId, available: true },
    ...overrides,
  });

const sessions = [
  session("s-root", {
    title: "稳定渲染进程黑屏",
    projectPath: "/alpha",
    updatedAt: "2026-01-02T09:00:00.000Z",
  }),
  child("s-first", "s-root", {
    title: "定位崩溃触发条件",
    projectPath: "/alpha",
    updatedAt: "2026-01-05T09:00:00.000Z",
  }),
  child("s-second", "s-root", {
    title: "修复渲染进程黑屏",
    projectPath: "/alpha",
    updatedAt: "2026-01-06T09:00:00.000Z",
  }),
  child("s-grandchild", "s-second", {
    title: "回归验证重启恢复",
    projectPath: "/alpha",
    updatedAt: "2026-01-07T09:00:00.000Z",
  }),
  child("s-great", "s-grandchild", {
    title: "补充黑屏回归场景",
    projectPath: "/alpha",
    updatedAt: "2026-01-08T09:00:00.000Z",
  }),
  session("s-plugin-root", {
    title: "插件架构设计",
    projectPath: "/alpha",
    origin: "user",
    updatedAt: "2026-01-03T09:00:00.000Z",
  }),
  child("s-plugin-child", "s-plugin-root", {
    title: "会话标题插件实施",
    projectPath: "/alpha",
    updatedAt: "2026-01-04T09:00:00.000Z",
  }),
  session("s-standalone", {
    title: "独立会话：没有来源",
    projectPath: "/alpha",
    updatedAt: "2026-01-01T09:00:00.000Z",
  }),
  child("s-cross", "s-elsewhere", {
    title: "跨项目来源的会话",
    projectPath: "/alpha",
    updatedAt: "2026-01-09T09:00:00.000Z",
  }),
];

const server = await createServer({
  root,
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false },
  esbuild: { jsx: "automatic" },
  appType: "custom",
  optimizeDeps: { noDiscovery: true, include: [] },
});

try {
  const { Sidebar } = await server.ssrLoadModule("/src/components/Sidebar.tsx");
  const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
  const { catalogs: loaded } = await server.ssrLoadModule("@minih-agent/i18n");
  await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: loaded["zh-CN"] } } });

  const seed = {
    sessions,
    sessionMeta: {},
    projectMeta: { "/alpha": { name: "Minih-Agent-Desktop" } },
    openProjectPaths: ["/alpha"],
    openProjects: [],
    workspace: null,
    activeProjectPath: null,
    activeSessionId: "s-grandchild",
    selectingSessionId: null,
    page: "chat",
    projectCollapsed: {},
    runningSessions: { "s-great": true },
    sessionView: {
      sort: "recent",
      archived: false,
      origins: ["user", "agent", "plugin", "task", "scheduled"],
    },
  };

  const render = (overrides, theme, activeSessionId = seed.activeSessionId) => {
    Object.assign(useAppStore.getInitialState(), seed, {
      activeSessionId,
      sessionView: { ...seed.sessionView, ...overrides },
    });
    globalThis.document = { documentElement: { dataset: { theme } } };
    return renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Sidebar, {
          collapsed: false,
          onToggle() {},
          sidebarWidth: 320,
          onWidthChange() {},
          onWidthCommit() {},
        }),
      ),
    );
  };

  // The entry stylesheet carries a content hash; read whichever build produced.
  const assetsDir = new URL("../../out/renderer/assets/", import.meta.url);
  const entryCss = (await readdir(assetsDir)).filter(
    (name) => name.startsWith("index-") && name.endsWith(".css"),
  );
  if (entryCss.length !== 1) {
    throw new Error(`expected one entry stylesheet, found ${entryCss.join(", ")}`);
  }
  const css = await readFile(new URL(entryCss[0], assetsDir), "utf8");
  /*
   * The production light theme is defined on `:root[data-theme="light"]`, so a
   * single page can only carry one theme. Re-scope that block onto a preview
   * frame, which is preview scaffolding only: the app itself never does this.
   */
  // The built sheet is minified, so the light rule is
  // `:root[data-theme=light]` without quotes and the block must be read by
  // matching braces rather than by a closing `}`.
  /*
   * Light gives the built sheet too many token rules to emit as one block: it is
   * split across several `:root[data-theme=light]{…}` rules (glass tint, sheen,
   * and the main palette). Re-scope every one of them onto the preview frame, or
   * the panel renders with half a palette.
   */
  const lightRules = /:root\[data-theme=light\](?![\w-])\{/g;
  let previewTheme = "";
  let match;
  let scoped = 0;
  while ((match = lightRules.exec(css)) !== null) {
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let end = open;
    for (; end < css.length; end += 1) {
      if (css[end] === "{") depth += 1;
      else if (css[end] === "}") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    previewTheme += `.frame[data-theme=light]{${css.slice(open + 1, end)}}`;
    scoped += 1;
  }
  if (scoped === 0) throw new Error("the built stylesheet has no light theme block");

  const panels = [
    ["分支视图 · 深色", render({ listMode: "branches" }, "dark")],
    ["分支视图 · 浅色", render({ listMode: "branches" }, "light")],
    [
      "折叠一个分支 · 深色",
      // The selection sits outside the folded branch on purpose: a selected
      // conversation always opens its own trail, so folding must be shown from
      // a row that is not inside it.
      render({ listMode: "branches", branchCollapsed: { "s-root": true } }, "dark", "s-plugin-child"),
    ],
    ["最近活跃（默认） · 深色", render({}, "dark")],
  ];

  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>Minih · 会话分支视图预览</title>
<style>${css}</style>
<style>${previewTheme}</style>
<style>
  body { margin: 0; background: #0b0b0c; font-family: -apple-system, "PingFang SC", sans-serif; }
  .preview { display: flex; flex-wrap: wrap; gap: 18px; padding: 18px; align-items: flex-start; }
  .frame { border-radius: 12px; overflow: hidden; box-shadow: 0 12px 40px #0008; background: var(--ds-bg-primary); }
  .frame[data-theme="light"] { color-scheme: light; }
  .frame > h2 { margin: 0; padding: 8px 12px; font-size: 12px; font-weight: 600; letter-spacing: .04em;
    color: #9aa3b2; background: #141518; }
  .frame .sidebar { width: 320px !important; height: 620px; display: flex; flex-direction: column; }
  .frame .sidebar-body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
  .frame .sidebar-session-groups { flex: 1; min-height: 0; overflow: auto; }
</style>
<body><div class="preview">
${panels
  .map(
    ([label, markup], index) => `<div class="frame" data-theme="${index % 2 === 1 || label.includes("浅色") ? "light" : "dark"}">
<h2>${label}</h2>${markup}</div>`,
  )
  .join("\n")}
</div></body></html>`;

  await mkdir(dirname(outFile), { recursive: true });
  await writeFile(outFile, html, "utf8");
  console.log("wrote", outFile);
} finally {
  await server.close();
}
