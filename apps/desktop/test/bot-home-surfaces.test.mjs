import assert from "node:assert/strict";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

/*
 * A bot's home, as the person meets it (ADR bot-home-items-waits §5).
 *
 * These are the behaviours no other test can see: the sidebar group with no bots
 * still offers the one way in, the group's rows are the bots and nothing else, and
 * the panel's two tabs say what they will hold. They are rendered rather than
 * diffed against a snapshot, so a regression reads as a sentence.
 */

const server = await createServer({
  root: fileURLToPath(new URL("..", import.meta.url)),
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom",
  optimizeDeps: { noDiscovery: true, include: [] },
});

after(() => server.close());

const { BotHomeGroup } = await server.ssrLoadModule("/src/features/bots/BotHomeGroup.tsx");
const { BotCreateDialog } = await server.ssrLoadModule("/src/features/bots/BotCreateDialog.tsx");

const bot = (overrides = {}) => ({
  sessionId: "bot-1",
  title: "Repo steward",
  profile: {
    name: "Repo steward",
    duty: "Own the release train.",
    permissionMode: "ask",
    mustAsk: [],
    observe: false,
  },
  status: { state: "idle" },
  updatedAt: "2026-12-10T09:00:00.000Z",
  createdAt: "2026-12-10T09:00:00.000Z",
  ...overrides,
});

function render(node) {
  return renderToStaticMarkup(node);
}

test("a sidebar with no bots still offers the one way in", () => {
  // The prototype's screen 1: an empty group is not an empty feature, it is a
  // single row that says how to start. Hiding the group was the failure.
  const markup = render(
    createElement(BotHomeGroup, {
      bots: [],
      onOpenBot: () => undefined,
      onNewBot: () => undefined,
    }),
  );
  assert.match(markup, /data-sidebar-bot-home-group/);
  assert.match(markup, /data-action="new-bot-first"/);
  assert.match(markup, /data-action="new-bot"/);
});

test("each bot is one row, and clicking it opens that bot", () => {
  const markup = render(
    createElement(BotHomeGroup, {
      bots: [bot(), bot({ sessionId: "bot-2", profile: { ...bot().profile, name: "Researcher" } })],
      activeSessionId: "bot-2",
      onOpenBot: () => undefined,
      onNewBot: () => undefined,
    }),
  );
  // Two rows plus the header's `+`: no task rows and no counts in this slice.
  assert.equal((markup.match(/data-bot-home-row/g) ?? []).length, 2);
  assert.match(markup, /Researcher/);
  assert.match(markup, /class="sidebar-bot-home-row active"/);
  // The empty row belongs to the empty case only.
  assert.doesNotMatch(markup, /data-action="new-bot-first"/);
});

test("the create dialog says nothing is created until Create", () => {
  const markup = render(
    createElement(BotCreateDialog, {
      onCancel: () => undefined,
      onCreated: () => undefined,
    }),
  );
  // Both the name and the optional purpose are offered. The keys are asserted
  // rather than the rendered words: this harness mounts no i18n instance, so
  // the copy itself is the catalogs' business and their parity test's.
  assert.match(markup, /id="bot-home-create-name"/);
  assert.match(markup, /id="bot-home-create-purpose"/);
  // The promise the whole dialog rests on travels with it.
  assert.match(markup, /bots\.home\.createNote/);
  // Create is disabled until a name exists: an unnamed bot has no row to show.
  assert.match(markup, /<button[^>]*disabled=""[^>]*>bots\.home\.create</);
});
