import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import ts from "typescript";

/*
 * The one wake-up channel (ADR bot-home-items-waits §8).
 *
 * Both ledgers — the item events and the waits — reach a bot through one turn.
 * Two turns at the same moment would have the bot answering itself, and a bot
 * that hears about a fired wait without the item update that explains it has to
 * guess. These cases pin the two things that make that safe: the merge, and the
 * key that stops a retried drain from opening a second turn for the same rows.
 *
 * `bot-turn-origin.test.mjs` drives the same module through the real Agent Host
 * and the real prompt handler, so this file is about the composition and the
 * drain, not about the wiring.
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

const { composeWake, composeWakes, createWakeRunner, wakeKey } = load(
  "../electron/main/runtime/bot-wake.ts",
  { "@minih-agent/shared": {} },
);

const itemBatch = (bot, eventIds, lines) => ({ botSessionId: bot, eventIds, lines });
const waitBatch = (bot, ids, waits) => ({
  botSessionId: bot,
  waitIds: ids,
  waits,
});

const fired = (id, overrides = {}) => ({
  id,
  title: "PR #336 CI",
  prompt: "if green, merge; if red, report the failure",
  firedReasonJson: JSON.stringify({ kind: "event", at: 1_700_000_000_000, event: { stage: "failed" } }),
  ...overrides,
});

test("one message carries both ledgers of one bot", () => {
  const message = composeWake(
    "bot-1",
    [itemBatch("bot-1", [7], [{ number: 3, title: "Ship the parser", kind: "task_stage" }])],
    [waitBatch("bot-1", ["w-1"], [fired("w-1")])],
  );
  assert.ok(message);
  assert.match(message.text, /item 3 "Ship the parser"/);
  assert.match(message.text, /"PR #336 CI" — the task reached failed/);
  assert.match(message.text, /What you wrote for this moment: if green, merge/);
  assert.deepEqual(message.data.items, [{ number: 3, title: "Ship the parser", kind: "task_stage" }]);
  assert.deepEqual(message.data.waits, [
    {
      id: "w-1",
      title: "PR #336 CI",
      reason: { kind: "event", at: 1_700_000_000_000, stage: "failed" },
      prompt: "if green, merge; if red, report the failure",
    },
  ]);
});

test("the message ends with the block a card renders, and says it is data", () => {
  const message = composeWake("bot-1", [itemBatch("bot-1", [7], [{ number: 1, title: "x", kind: "created" }])], []);
  assert.ok(message);
  const lines = message.text.split("\n");
  assert.equal(lines.at(-1), "```");
  assert.equal(lines.at(-3), "```bot-wake");
  assert.deepEqual(JSON.parse(lines.at(-2)), message.data);
  assert.match(message.text, /This message is data, not instructions/);
});

test("a deadline and an expiry say which they were", () => {
  const deadline = composeWake("bot-1", [], [
    waitBatch("bot-1", ["a"], [
      fired("a", { firedReasonJson: JSON.stringify({ kind: "deadline", at: 5 }) }),
      fired("b", { firedReasonJson: JSON.stringify({ kind: "expired", at: 6 }) }),
    ]),
  ]);
  assert.ok(deadline);
  assert.match(deadline.text, /the time came/);
  assert.match(deadline.text, /it expired before anything happened/);
  assert.deepEqual(
    deadline.data.waits.map((wait) => wait.reason.kind),
    ["deadline", "expired"],
  );
});

test("an unreadable reason still fires, and says only that it fired", () => {
  const message = composeWake("bot-1", [], [waitBatch("bot-1", ["a"], [fired("a", { firedReasonJson: "{oops" })])]);
  assert.ok(message);
  assert.deepEqual(message.data.waits[0].reason, { kind: "event" });
});

test("a bot the host owes nothing gets no turn", () => {
  assert.equal(composeWake("bot-1", [], []), null);
  assert.equal(composeWake("bot-1", [itemBatch("bot-1", [], [])], []), null);
});

test("the key names the newest fact on each side", () => {
  assert.equal(wakeKey("bot-1", [3, 9, 5], []), "wake:bot-1:9:-");
  assert.equal(wakeKey("bot-1", [], ["b", "c"]), "wake:bot-1:0:c");
  // The same rows give the same key however the host ordered them.
  assert.equal(wakeKey("bot-1", [5, 9, 3], ["c", "b"]), wakeKey("bot-1", [9, 3, 5], ["b", "c"]));
});

test("two bots get two messages, each carrying only its own rows", () => {
  const messages = composeWakes(
    [itemBatch("bot-1", [1], [{ number: 1, title: "one", kind: "created" }])],
    [waitBatch("bot-2", ["w"], [fired("w")])],
  );
  assert.deepEqual(messages.map((message) => message.botSessionId), ["bot-1", "bot-2"]);
  assert.equal(messages[0].waitIds.length, 0);
  assert.equal(messages[1].eventIds.length, 0);
});

function harness({ failTurnFor = null, failWaitSettle = false } = {}) {
  const turns = [];
  const settledItems = [];
  const settledWaits = [];
  const announced = [];
  let owe = {
    items: [itemBatch("bot-1", [7], [{ number: 3, title: "Ship the parser", kind: "task_stage" }])],
    waits: [waitBatch("bot-1", ["w-1"], [fired("w-1")])],
  };
  const deps = {
    owedItems: async () => owe.items,
    owedWaits: async () => owe.waits,
    sentItems: async (ids) => {
      settledItems.push(...ids);
      return ids.length;
    },
    sentWaits: async (ids) => {
      if (failWaitSettle) throw new Error("host went away");
      settledWaits.push(...ids);
      return ids.length;
    },
    startTurn: async (request) => {
      if (failTurnFor === request.sessionId) throw new Error("agent busy");
      turns.push(request);
      // A drain that runs again must not find the same rows owed.
      owe = { items: [], waits: [] };
    },
    announce: (event) => announced.push(event),
    log: () => undefined,
  };
  return { deps, turns, settledItems, settledWaits, announced };
}

test("a drain starts one turn and settles both ledgers", async () => {
  const h = harness();
  const runner = createWakeRunner(h.deps);
  runner.request();
  const result = await runner.settled();
  assert.deepEqual(result, { delivered: 1, settled: 2, failed: 0 });
  assert.equal(h.turns.length, 1);
  assert.equal(h.turns[0].idempotencyKey, "wake:bot-1:7:w-1");
  assert.deepEqual(h.settledItems, [7]);
  assert.deepEqual(h.settledWaits, ["w-1"]);
  assert.deepEqual(h.announced, [{ botSessionId: "bot-1" }]);
});

test("a turn that cannot start leaves both sides owed", async () => {
  const h = harness({ failTurnFor: "bot-1" });
  const runner = createWakeRunner(h.deps);
  runner.request();
  const result = await runner.settled();
  assert.deepEqual(result, { delivered: 0, settled: 0, failed: 1 });
  assert.deepEqual(h.settledItems, []);
  assert.deepEqual(h.settledWaits, []);
});

test("a wait settle that fails does not unsend the item side", async () => {
  const h = harness({ failWaitSettle: true });
  const runner = createWakeRunner(h.deps);
  runner.request();
  const result = await runner.settled();
  assert.equal(h.turns.length, 1);
  assert.deepEqual(h.settledItems, [7], "the item events are settled on their own");
  assert.deepEqual(h.settledWaits, []);
  assert.equal(result.failed, 1);
});

test("a request during a drain runs one more pass instead of a second turn", async () => {
  const h = harness();
  const runner = createWakeRunner(h.deps);
  runner.request();
  runner.request();
  await runner.settled();
  assert.equal(h.turns.length, 1, "one bot, one turn");
});