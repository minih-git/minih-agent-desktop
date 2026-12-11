import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

/*
 * The greeting turn: what a created bot says before its owner writes anything.
 *
 * The two things that must hold are the reasons this is its own function — no
 * user row, and no first-run stamp — so they are what these tests assert.
 *
 * In `apps/desktop/test/` rather than beside the source, because that is the
 * directory CI runs (`node --test test/*.test.mjs`); a vitest file next to a
 * Main module is invisible to it (PR #242).
 */

const { startBotGreetingTurn } = await import("../electron/main/runtime/bot-home-greeting.ts");
const { GREETING_TURN_TEXT } = await import("../electron/main/runtime/bot-home-briefing.ts");

function deps(options = {}) {
  const hostCalls = [];
  const sidecarCalls = [];
  const settled = [];
  const origins = [];
  const made = {
    host: {
      call: async (method) => {
        hostCalls.push(method);
        if (method === "settings.get") return {};
        return {
          session: { id: "bot-1", role: "bot", messages: options.messages ?? [] },
        };
      },
    },
    sidecar: {
      call: async (method, params) => {
        sidecarCalls.push({ method, params: params ?? {} });
        return { accepted: true };
      },
    },
    resolveLaunch: async () => ({
      providerId: "provider",
      modelId: "model",
      sidecarParams: { sessionId: "bot-1" },
    }),
    beginTurn: async () => "turn-1",
    recordTurnStart: (sessionId, turnId) => settled.push(`${sessionId}:${turnId}`),
    // A greeting is Main's own turn: nobody typed it, so a dispatch from inside it
    // is pinned to `ask`. Recorded beside the turn it belongs to.
    recordTurnOrigin: (sessionId, turnId, origin) => origins.push(`${sessionId}:${turnId}:${origin}`),
    log: () => undefined,
  };
  return { made, hostCalls, sidecarCalls, settled, origins };
}

test("greeting: one turn, with the created notice as both its content and its brief", async () => {
  const { made, sidecarCalls, settled, origins } = deps();
  const outcome = await startBotGreetingTurn(made, "bot-1");
  assert.deepEqual(outcome, { started: true });
  assert.equal(sidecarCalls.length, 1);
  const prompt = sidecarCalls[0];
  assert.equal(prompt.method, "agent.prompt");
  assert.equal(prompt.params.content, GREETING_TURN_TEXT);
  assert.equal(prompt.params.turnBriefing, GREETING_TURN_TEXT);
  assert.equal(prompt.params.turnId, "turn-1");
  // The turn is registered as this session's active one, so a later prompt
  // queues behind it instead of racing it.
  assert.deepEqual(settled, ["bot-1:turn-1"]);
  // And the turn is recorded as the host's own, which is what pins any dispatch
  // from inside it to `ask`.
  assert.deepEqual(origins, ["bot-1:turn-1:host"]);
  // A greeting is not a stored message: the transcript is untouched.
  assert.equal(sidecarCalls.some((call) => call.method === "session.appendMessage"), false);
});

test("greeting: a chat that already has history is not greeted", async () => {
  // An employee promoted from an existing conversation has messages already;
  // its first turn was long ago, and it must not be handed first-run rules.
  const { made, sidecarCalls } = deps({ messages: [{ id: "m1", role: "user" }] });
  const outcome = await startBotGreetingTurn(made, "bot-1");
  assert.equal(outcome.started, false);
  assert.deepEqual(sidecarCalls, []);
});

test("greeting: a turn that cannot start is answered, not thrown", async () => {
  // A created bot exists whether or not its greeting did: the failure is one
  // empty chat the person can type in, not a create that reports an error.
  const { made } = deps();
  made.sidecar.call = async () => ({ accepted: false });
  const outcome = await startBotGreetingTurn(made, "bot-1");
  assert.deepEqual(outcome, { started: false, reason: "prompt not accepted" });
});
