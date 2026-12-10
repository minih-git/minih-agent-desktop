import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@minih-agent/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

/*
 * The turn's process disclosure follows the running turn, not the tail part
 * alone. `projectTurnProcess` moves a live trailing narration out of the
 * process as the answer, so a disclosure that only opened while it owned the
 * turn's tail collapsed on every streamed paragraph and reopened on the next
 * tool call (ADR turn-process-and-thinking-display: a running turn keeps its
 * process open and folds it when the turn finishes).
 */
const message = (id, role, content, extra = {}) => ({
  id,
  role,
  content,
  createdAt: "2026-10-30T00:00:00.000Z",
  ...extra,
});
const tool = (id, offsetSeconds, extra = {}) =>
  message(id, "tool", "", {
    toolName: "Read",
    toolResult: "result",
    createdAt: `2026-10-30T00:00:${String(offsetSeconds).padStart(2, "0")}.000Z`,
    ...extra,
  });

const answer = message("answer", "assistant", "Finished", {
  status: "complete",
  createdAt: "2026-10-30T00:00:30.000Z",
});

test("a running turn keeps its process disclosure open while narration streams", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    resolve: {
      alias: {
        "@minih-agent/plugin-sdk": fileURLToPath(
          new URL("../../../packages/plugin-sdk/src/index.ts", import.meta.url),
        ),
      },
    },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { AssistantTurn } = await server.ssrLoadModule(
      "/src/features/chat/transcript/AssistantTurn.tsx",
    );
    const { buildTranscriptEntries } = await server.ssrLoadModule(
      "/src/lib/assistant-turns.ts",
    );
    const { SlotSessionProvider } = await server.ssrLoadModule(
      "/src/plugins/renderer-slots/use-slots.tsx",
    );
    const { useAppStore } = await server.ssrLoadModule(
      "/src/stores/app-store.ts",
    );
    const i18n = createInstance();
    await i18n.init({
      lng: "en",
      resources: { en: { translation: catalogs.en } },
    });

    // `standard` is the whole-turn fold, `compact` the per-segment one; both
    // have to hold the process open while the turn runs.
    const withDensity = (transcriptDensity) => {
      useAppStore.setState((state) => ({
        ...state,
        settings: {
          ...(state.settings ?? {
            defaultMode: "agent",
            theme: "dark",
            enterToSend: true,
            onboardingDismissed: true,
          }),
          transcriptDensity,
        },
      }));
      // The store caches the resolved preference per settings object.
      assert.equal(
        useAppStore.getState().settings.transcriptDensity,
        transcriptDensity,
      );
    };

    const entryFor = (messages) => {
      const entry = buildTranscriptEntries(messages).entries.find(
        (candidate) => candidate.kind === "assistant-turn",
      );
      assert.equal(entry.kind, "assistant-turn");
      return entry;
    };

    const render = (entry, isActive) =>
      renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(
            SlotSessionProvider,
            { sessionId: "fixture" },
            createElement(AssistantTurn, {
              entry,
              isActive,
              delegationsLive: isActive,
            }),
          ),
        ),
      );

    const narration = message("narration", "assistant", "Checking the header", {
      status: "streaming",
    });
    const streamTool = tool("stream-tool", 12, { status: "streaming" });

    for (const density of ["standard", "compact"]) {
      withDensity(density);

      // The representative path: one completed tool, then streamed narration.
      // The narration is projected out as the answer, so the process has to
      // follow its last part and stay open.
      const narrating = entryFor([
        message("user", "user", "Inspect"),
        tool("read", 2),
        narration,
      ]);
      const running = render(narrating, true);
      assert.match(running, /class="turn-process open active"/);
      assert.equal((running.match(/aria-expanded="true"/g) ?? []).length, 1);
      assert.doesNotMatch(running, /turn-process-body"[^>]* hidden=""|hidden=""/);
      assert.match(running, /class="tool-activity-label running"/);

      // Once the turn finishes the same parts fold as before in `standard`,
      // and the completed compact segment reports its settled step header.
      const finished = render(narrating, false);
      assert.doesNotMatch(finished, /turn-process open/);
      assert.doesNotMatch(finished, /activity-marker/);
      assert.match(finished, /aria-expanded="false"/);
      assert.match(finished, /hidden=""/);

      // The next tool call owns the tail again and the process stays open;
      // this is the baseline the bug interrupted.
      const tooling = entryFor([
        message("user", "user", "Inspect"),
        tool("read", 2),
        narration,
        streamTool,
      ]);
      const toolingHtml = render(tooling, true);
      assert.match(toolingHtml, /class="turn-process open active"/);
      assert.equal((toolingHtml.match(/aria-expanded="true"/g) ?? []).length, 1);
    }

    // A completed turn with its final answer still folds behind the header.
    withDensity("standard");
    const answered = entryFor([
      message("user", "user", "Inspect"),
      tool("read", 2),
      answer,
    ]);
    const settled = render(answered, false);
    assert.match(settled, /class="turn-process"/);
    assert.doesNotMatch(settled, /turn-process open/);
    assert.match(settled, /aria-expanded="false"/);
  } finally {
    await server.close();
  }
});
