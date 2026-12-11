import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import ts from "typescript";

/*
 * Item mail delivery (ADR bot-home-items-waits §5).
 *
 * The host writes `mail='owed'` with the fact and composes the message; this
 * module delivers it. Three properties are Main's own and nothing else can pin
 * them:
 *
 * - a batch reaches the bot's Home Chat as the host's own turn, under the
 *   idempotency key the composer chose;
 * - `sent` is written only after the turn started, so a crash between the two
 *   means the news arrives again rather than never;
 * - a drain requested while one is running runs once more afterwards, instead of
 *   opening a second turn for rows the first drain already read.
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
    assert.fail(`unexpected value import in the mail module: ${id}`);
  }, module.exports, module);
  return module.exports;
}

const { drainItemMail, createItemMailRunner } = load(
  "../electron/main/runtime/bot-item-mail.ts",
);

function batch(botSessionId, ids) {
  return {
    botSessionId,
    idempotencyKey: `item-mail:${Math.max(...ids)}`,
    text: `Item update for ${botSessionId}`,
    eventIds: ids,
  };
}

test("one batch becomes one turn, then the events it carried are settled", async () => {
  const order = [];
  const result = await drainItemMail({
    owed: async () => [batch("bot-a", [3, 4])],
    startTurn: async (request) => order.push(["turn", request.idempotencyKey]),
    sent: async (ids) => {
      order.push(["sent", ids]);
      return ids.length;
    },
    announce: (event) => order.push(["announce", event.botSessionId]),
    log: () => undefined,
  });
  assert.deepEqual(result, { delivered: 1, settled: 2, failed: 0 });
  assert.deepEqual(order, [
    ["turn", "item-mail:4"],
    ["sent", [3, 4]],
    ["announce", "bot-a"],
  ]);
});

test("a turn that cannot start leaves its events owed and the others delivered", async () => {
  const settled = [];
  const result = await drainItemMail({
    owed: async () => [batch("bot-a", [1]), batch("bot-b", [2])],
    startTurn: async (request) => {
      if (request.sessionId === "bot-a") throw new Error("no runtime");
    },
    sent: async (ids) => {
      settled.push(...ids);
      return ids.length;
    },
    announce: () => undefined,
    log: () => undefined,
  });
  assert.equal(result.delivered, 1);
  assert.equal(result.failed, 1);
  // Only the delivered batch settled: the failed one is retried by the next pass.
  assert.deepEqual(settled, [2]);
});

test("a settle that fails reports the failure and does not claim the delivery", async () => {
  const result = await drainItemMail({
    owed: async () => [batch("bot-a", [5])],
    startTurn: async () => undefined,
    sent: async () => {
      throw new Error("host unavailable");
    },
    announce: () => assert.fail("a batch that did not settle must not announce"),
    log: () => undefined,
  });
  assert.equal(result.delivered, 1);
  assert.equal(result.failed, 1);
});

test("nothing owed means nothing happens", async () => {
  const result = await drainItemMail({
    owed: async () => [],
    startTurn: async () => assert.fail("no turn for no mail"),
    sent: async () => assert.fail("nothing to settle"),
    announce: () => assert.fail("nothing to announce"),
    log: () => undefined,
  });
  assert.deepEqual(result, { delivered: 0, settled: 0, failed: 0 });
});

test("a drain requested during a drain runs again afterwards, not beside it", async () => {
  let passes = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  const runner = createItemMailRunner({
    owed: async () => {
      passes += 1;
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      // The first pass owes something, the second does not: the point is that the
      // second pass ran at all, and that the two never overlapped.
      return passes === 1 ? [batch("bot-a", [1])] : [];
    },
    startTurn: async () => undefined,
    sent: async (ids) => {
      concurrent -= 1;
      return ids.length;
    },
    announce: () => undefined,
    log: () => undefined,
  });
  runner.request();
  runner.request();
  runner.request();
  const result = await runner.settled();
  assert.equal(maxConcurrent, 1, "two drains must never run at once");
  assert.equal(passes, 2, "the queued request runs one more pass");
  assert.equal(result.delivered, 1);
});
