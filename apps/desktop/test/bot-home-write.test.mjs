import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

/*
 * A bot writing its own home (ADR bot-home-items-waits §2.3 and §5).
 *
 * Two failures this pins, and they are different failures:
 *
 * - the next turn must not report the bot's own change back to it as somebody
 *   else's — that is `rememberOwnWrite`;
 * - a mounted memory panel must re-read — that is the announced event.
 *
 * It lives here, in the suite `apps/desktop` actually runs (`node --test
 * test/*.test.mjs`), rather than beside the source as a `.test.ts`: a vitest
 * file next to a Main module is invisible to CI (PR #242).
 */

const { handleBotHomeWrite } = await import("../electron/main/runtime/bot-home-write.ts");
const { createBotHomeState } = await import("../electron/main/runtime/bot-home-state.ts");

function harness(readings) {
  const remembered = [];
  const announced = [];
  const logs = [];
  const state = createBotHomeState({
    ensure: async () => undefined,
    read: async () => ({
      soul: "",
      memory: "",
      soulHash: "",
      memoryHash: "",
      topics: [],
    }),
  });
  return {
    state,
    remembered,
    announced,
    logs,
    deps: {
      state: {
        rememberOwnWrite: (sessionId, home) => {
          remembered.push(home);
          state.rememberOwnWrite(sessionId, home);
        },
      },
      read: async () => ({
        memory: readings.memory,
        topics: readings.topics ?? [],
      }),
      announce: (event) => announced.push(event.botSessionId),
      log: (message) => logs.push(message),
    },
  };
}

const envelope = { sessionId: "bot-1" };

test("a successful memory write is recorded as the chat's own, and announced", async () => {
  const h = harness({ memory: "2026-12-10 Rust is 1.95 here.\n" });
  await handleBotHomeWrite(h.deps, envelope, "BotMemory", false);
  assert.equal(h.remembered.length, 1);
  assert.equal(h.remembered[0].memory, "2026-12-10 Rust is 1.95 here.\n");
  assert.deepEqual(h.announced, ["bot-1"]);
});

test("a SOUL write does the same, so the profile page is not stale", async () => {
  const h = harness({ memory: "" });
  await handleBotHomeWrite(h.deps, envelope, "BotSoul", false);
  assert.deepEqual(h.announced, ["bot-1"]);
});

test("a refused write changed nothing, so it is ignored", async () => {
  const h = harness({ memory: "" });
  await handleBotHomeWrite(h.deps, envelope, "BotMemory", true);
  assert.deepEqual(h.remembered, []);
  assert.deepEqual(h.announced, []);
});

test("any other tool is ignored", async () => {
  const h = harness({ memory: "" });
  await handleBotHomeWrite(h.deps, envelope, "Bash", false);
  await handleBotHomeWrite(h.deps, envelope, undefined, false);
  assert.deepEqual(h.remembered, []);
  assert.deepEqual(h.announced, []);
});

test("a failed re-read is logged instead of failing the turn", async () => {
  const h = harness({ memory: "" });
  h.deps.read = async () => {
    throw new Error("host unavailable");
  };
  await handleBotHomeWrite(h.deps, envelope, "BotMemory", false);
  assert.equal(h.logs.length, 1);
  // Nothing is announced either: a panel re-reading now would get the same
  // failure, and a false announcement is worse than none.
  assert.deepEqual(h.announced, []);
});

/* ---- a bot's own memory write and the next turn's brief ------------------ */

const snapshot = (memory) => ({
  soul: "",
  memory,
  soulHash: "",
  memoryHash: "",
  topics: [],
});

/** A chat that has been launched and briefed once, holding `memoryBefore`. */
async function launched(memoryBefore) {
  const state = createBotHomeState({
    ensure: async () => undefined,
    read: async () => snapshot(memoryBefore),
  });
  await state.launchFor("bot-1", "Repo steward");
  state.briefingFor("bot-1", { firstRun: false, snapshot: snapshot(memoryBefore) });
  return state;
}

test("the bot's own memory write is not reported back to it as somebody else's change", async () => {
  const memoryBefore = "2026-12-09 first fact\n";
  const memoryAfter = `${memoryBefore}2026-12-10 second fact\n`;
  const state = await launched(memoryBefore);
  // The bot writes through its own tool.
  state.rememberOwnWrite("bot-1", { memory: memoryAfter });
  // The next turn sees the new file and must say nothing about it.
  const brief = state.briefingFor("bot-1", { firstRun: false, snapshot: snapshot(memoryAfter) });
  assert.ok(!(brief ?? "").includes("changed outside this chat"), brief ?? "");
});

test("the person's own write in the panel is reported on the next turn", async () => {
  const memoryBefore = "2026-12-09 first fact\n";
  const memoryAfter = `${memoryBefore}2026-12-10 second fact\n`;
  const state = await launched(memoryBefore);
  // No `rememberOwnWrite`: the person's IPC write is somebody else's change to
  // this chat, which is exactly what the notice is for.
  const brief = state.briefingFor("bot-1", { firstRun: false, snapshot: snapshot(memoryAfter) });
  assert.ok((brief ?? "").includes("changed outside this chat"), brief ?? "");
  assert.ok((brief ?? "").includes("second fact"), brief ?? "");
});
