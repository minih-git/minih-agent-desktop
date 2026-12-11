import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import ts from "typescript";

/*
 * What the renderer may ask the item ledger (ADR bot-home-items-waits §7).
 *
 * `bot/items/call` was a prefix forwarder: any `botItems.` name reached the host,
 * including `botItems.mail.owed`, `botItems.mail.sent` and
 * `botItems.startWorker`. The first two are the delivery ledger — a renderer that
 * marked an owed event `sent` would swallow the bot's message — and the third is
 * the dispatch, whose permission ceiling is applied inside the host call that a
 * renderer could otherwise reach with its own arguments.
 *
 * The list is now closed. This file drives the real IPC handler and asserts both
 * directions: the six methods a surface uses reach the host, and everything else
 * is refused before any host call is made.
 */

function load(relative, imports = {}) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)((id) => {
    if (Object.hasOwn(imports, id)) return imports[id];
    assert.fail(`unexpected value import: ${id}`);
  }, module.exports, module);
  return module.exports;
}

// The two modules are loaded by source rather than through the workspace barrel:
// this file needs one channel name and one allowlist, and the barrel would drag
// in every domain module with it.
const protocol = load("../../../packages/shared/src/protocol.ts", {});
const IPC = protocol.IPC;
const shared = { IPC };
const { registerBotIpc, RENDERER_ITEM_METHODS } = load("../electron/main/ipc/bot-ipc.ts", {
  "@minih-agent/shared": shared,
  "../runtime/bot-home-greeting.js": { GREETING_TURN_TEXT: "" },
});

/** A registration whose host records every method it is asked for. */
function harness() {
  const calls = [];
  const emitted = [];
  const handlers = new Map();
  registerBotIpc({
    registrar: {
      ipcMain: {},
      handle: (channel, handler) => handlers.set(channel, handler),
      handleWithEvent: (channel, handler) => handlers.set(channel, handler),
      assertMainWindowSender: () => undefined,
    },
    getHost: () => ({
      isAvailable: () => true,
      async call(method, params) {
        calls.push({ method, params });
        return { ok: true };
      },
    }),
    sendToRenderer: (channel, payload) => emitted.push({ channel, payload }),
    sessionCollaboration: {},
    tasks: {},
  });
  return { calls, emitted, call: handlers.get(shared.IPC.invoke.botItemsCall) };
}

test("the six methods a surface uses reach the host", async () => {
  const { calls, call } = harness();
  for (const method of [
    "botItems.list",
    "botItems.get",
    "botItems.needsYou",
    "botItems.answer",
    "botItems.comment",
    "botItems.close",
  ]) {
    await call({ botSessionId: "bot-1", method, params: {} });
    assert.equal(calls.at(-1).method, method);
    // The session is added by this boundary, never taken from a nested argument.
    assert.equal(calls.at(-1).params.botSessionId, "bot-1");
  }
});

test("the delivery ledger and the dispatch are refused before any host call", async () => {
  const { calls, call } = harness();
  for (const method of [
    "botItems.mail.owed",
    "botItems.mail.sent",
    "botItems.startWorker",
    "botItems.workerStarted",
    "botItems.nope",
  ]) {
    await assert.rejects(
      () => call({ botSessionId: "bot-1", method, params: {} }),
      (error) => error.errorCode === "INVALID_ARGUMENT",
      `${method} was forwarded`,
    );
  }
  assert.deepEqual(calls, [], "a refused method must not reach the host");
});

test("a call without a bot session is refused, whichever method it names", async () => {
  const { calls, call } = harness();
  await assert.rejects(() => call({ botSessionId: "", method: "botItems.list", params: {} }));
  assert.deepEqual(calls, []);
});

test("every method the renderer's own client calls is on the list", async () => {
  // The other direction: a surface that called something outside the list would
  // fail at runtime, so the client and the boundary are checked against each
  // other rather than each against a copy of the list.
  const source = fs.readFileSync(new URL("../src/lib/bot-items-api.ts", import.meta.url), "utf8");
  const used = new Set([...source.matchAll(/"(botItems\.[A-Za-z.]+)"/g)].map((match) => match[1]));
  assert.ok(used.size > 0, "the client names no methods");
  for (const method of used) {
    assert.ok(RENDERER_ITEM_METHODS.has(method), `${method} is called but not allowed`);
  }
});
