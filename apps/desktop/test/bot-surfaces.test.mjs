import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@minih-agent/i18n";
import { IPC } from "@minih-agent/shared";
import { createServer } from "vite";

/*
 * The bot surfaces as a person meets them (ADR bot-sessions-and-steward §5,
 * ADR bot-home-items-waits §5): the profile form's locked actions.
 *
 * The component is the production one and i18n is the real catalog. Server
 * rendering runs no effects, so a surface reads its roster through the `bots`
 * data seam the components expose; the IPC edge stays mocked so the tests can
 * also prove what a mount does **not** call.
 */

const bot = (patch) => ({
  sessionId: patch.sessionId,
  title: patch.name,
  profile: {
    name: patch.name,
    permissionMode: "ask",
    mustAsk: ["deploy", "delete", "spend"],
    observe: true,
    ...patch.profile,
  },
  status: patch.status ?? { kind: "idle" },
  updatedAt: "2026-11-11T00:00:00.000Z",
  createdAt: "2026-11-11T00:00:00.000Z",
});

async function harness(t, { bots: seeded = [], tasks: seededTasks = [] } = {}) {
  const calls = [];
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { origin: "http://localhost" },
      addEventListener() {},
      removeEventListener() {},
      minihAgent: {
        invoke: async (channel, input) => {
          calls.push({ channel, input });
          // A surface with no data seam reads the roster and the tasks itself;
          // these lists are empty so a dot shows what the test passed in.
          if (channel === IPC.invoke.botList) return { ok: true, data: { bots: seeded } };
          if (channel === IPC.invoke.taskList) return { ok: true, data: { tasks: seededTasks } };
          return { ok: true, data: undefined };
        },
        on: () => () => undefined,
      },
    },
  });

  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });

  t.after(async () => {
    await server.close();
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else delete globalThis.window;
  });

  return {
    server,
    callsTo: (channel) => calls.filter((call) => call.channel === channel),
    render: (element) =>
      renderToStaticMarkup(createElement(I18nextProvider, { i18n }, element)),
  };
}


test("the employee form locks the three always-asked actions", async (t) => {
  const h = await harness(t);
  const { BotFormCard } = await h.server.ssrLoadModule("/src/features/bots/BotFormCard.tsx");
  const { draftFromBot } = await h.server.ssrLoadModule("/src/features/bots/bot-draft.ts");
  const html = h.render(
    createElement(BotFormCard, {
      // A profile stored before the three were shown on the form: the control has
      // to show the truth, not the stored omission.
      initial: draftFromBot(
        bot({ sessionId: "s-1", name: "Router 后端", profile: { mustAsk: [] } }),
      ),
      definitions: [{ id: "steward", label: "steward · Steward" }],
      title: "Edit employee",
      busy: false,
      error: null,
      onCancel: () => undefined,
      onSubmit: () => undefined,
    }),
  );

  // Deploy, delete and spend are checked and disabled, each labelled "always
  // asks" — the executing side adds them regardless of what this control says.
  for (const label of ["Deploy", "Delete", "Spend"]) {
    const input = html.match(
      new RegExp(`<input[^>]*aria-label="${label}"[^>]*>`),
    )?.[0];
    assert.ok(input, `${label} is rendered`);
    assert.match(input, /checked=""/, label);
    assert.match(input, /disabled=""/, label);
  }
  // The optional ones are neither.
  for (const label of ["Push", "Merge", "Change criteria"]) {
    const input = html.match(new RegExp(`<input[^>]*aria-label="${label}"[^>]*>`))?.[0];
    assert.ok(input, `${label} is rendered`);
    assert.doesNotMatch(input, /checked=""/, label);
    assert.doesNotMatch(input, /disabled=""/, label);
  }
});
