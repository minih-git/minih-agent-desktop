import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const componentSource = await readFile(
  new URL("../src/components/NotificationCenter.tsx", import.meta.url),
  "utf8",
);
const rowSource = await readFile(
  new URL("../src/components/NotificationRow.tsx", import.meta.url),
  "utf8",
);
const globalStyles = await loadStyles();
const englishCatalog = await readFile(
  new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url),
  "utf8",
);
const chineseCatalog = await readFile(
  new URL("../../../packages/i18n/src/locales/zh-CN/index.ts", import.meta.url),
  "utf8",
);

test("notification center exposes an accessible sidebar footer trigger and dialog", () => {
  assert.match(componentSource, /<IconBell size=\{14\} aria-hidden \/>/);
  assert.match(componentSource, /className=\{`footer-notification notification-trigger/);
  assert.match(componentSource, /onBeforeOpen\?\.\(\)/);
  assert.match(componentSource, /aria-haspopup="dialog"/);
  assert.match(componentSource, /aria-controls="notification-popover"/);
  assert.match(componentSource, /aria-expanded=\{open\}/);
  assert.match(componentSource, /role="dialog"/);
  assert.match(componentSource, /aria-labelledby="notification-title"/);
  assert.match(componentSource, /unreadCount > 99 \? "99\+" : unreadCount/);
});

test("notification center supports filtering, bulk actions, and session navigation", () => {
  assert.match(componentSource, /filter === "unread"/);
  assert.match(componentSource, /unreadSessions\.has\(notification\.sessionId\)/);
  assert.match(componentSource, /aria-pressed=\{filter === value\}/);
  assert.match(componentSource, /markAllNotificationsRead/);
  assert.match(componentSource, /clearNotifications/);
  assert.match(componentSource, /openNotification\(notification\.id\)/);
  assert.match(rowSource, /notification\.kind === "task\.failed"/);
  assert.match(rowSource, /notification\.errorCode/);
});

test("notification popover preserves keyboard and focus behavior", () => {
  assert.match(componentSource, /event\.key !== "Escape"/);
  assert.match(componentSource, /"ArrowDown", "ArrowUp", "Home", "End"/);
  assert.match(componentSource, /\.notification-item:not\(:disabled\)/);
  assert.match(componentSource, /Math\.max\(0,/);
  assert.match(componentSource, /Math\.min\(buttons\.length - 1,/);
  assert.match(componentSource, /triggerRef\.current\?\.focus\(\)/);
  assert.match(componentSource, /rootRef\.current\?\.contains/);
  assert.match(componentSource, /popoverRef\.current\?\.contains/);
  assert.match(componentSource, /portalToBody/);
  assert.match(componentSource, /notification-popover-portaled/);
  assert.match(componentSource, /\.notification-item\.unread, \.notification-item/);
  assert.match(componentSource, /\.notification-filter\.active/);
  assert.match(componentSource, /aria-live="polite"/);
});

test("notification content is localized and timestamps are relative", () => {
  // The row reads its moment through the renderer's one relative-time
  // formatter (lib/relative-moment.ts) instead of building a phrase by hand.
  assert.match(rowSource, /formatRelativeMoment\(notification\.createdAt/);
  assert.match(rowSource, /justNow: t\("notifications\.justNow"\)/);
  assert.match(englishCatalog, /notifications:\s*\{/);
  assert.match(englishCatalog, /failedBodyWithCode:/);
  assert.match(chineseCatalog, /notifications:\s*\{/);
  assert.match(chineseCatalog, /failedBodyWithCode:/);
  for (const catalog of [englishCatalog, chineseCatalog]) {
    assert.match(catalog, /pluginViewNeedsSession:/);
    assert.match(catalog, /pluginTargetUnavailable:/);
  }
  assert.match(componentSource, /PLUGIN_NOTIFICATION_VIEW_REQUIRES_SESSION/);
  assert.match(componentSource, /PLUGIN_NOTIFICATION_TARGET_UNAVAILABLE/);
});

test("notification popover has bounded desktop and mobile layouts", () => {
  assert.match(
    globalStyles,
    /\.notification-popover\s*\{[^}]*width:\s*min\(360px, calc\(100vw - 24px\)\);[^}]*max-height:\s*min\(560px, calc\(100vh - 58px\)\);/s,
  );
  assert.match(
    globalStyles,
    /\.notification-popover\s*\{[^}]*position:\s*fixed;[^}]*top:\s*auto;[^}]*left:\s*0;/s,
  );
  assert.match(
    globalStyles,
    /\.notification-popover-portaled\s*\{[^}]*z-index:\s*60;/s,
  );
  assert.match(componentSource, /style=\{\{ bottom: popoverPos\.bottom, left: popoverPos\.left \}\}/);
  assert.match(globalStyles, /\.notification-badge\s*\{[^}]*var\(--ds-bg-sidebar\)/s);
  assert.match(globalStyles, /\.notification-list\s*\{[^}]*overflow-y:\s*auto;/s);
  assert.match(globalStyles, /\.notification-item\.unread\s*\{/);
});

test("plugin rows share the bell with their own words and the local count", () => {
  assert.match(componentSource, /bellNotifications\(storedNotifications\)/);
  assert.match(componentSource, /unreadNotificationCount\(storedNotifications\)/);
  assert.match(componentSource, /pluginNotificationTarget\(notification, pluginViews\)/);
  assert.match(rowSource, /isPluginNotification\(notification\)/);
  assert.match(rowSource, /className="notification-plugin-name"/);
  assert.match(rowSource, /collapsedNotificationCount\(notification\)/);
  assert.match(rowSource, /"notifications\.pluginCollapsed"/);
  assert.match(globalStyles, /\.notification-plugin-name\s*\{/);
  assert.match(globalStyles, /\.notification-kind-icon\.plugin\s*\{/);
  assert.match(englishCatalog, /pluginCollapsed:/);
  assert.match(chineseCatalog, /pluginCollapsed: "另有 \{\{count\}\} 条通知被折叠"/);
});
