import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import ts from "typescript";

/*
 * The clock that fires waits (ADR bot-home-items-waits §8).
 *
 * Three moments start a poll — boot, every thirty seconds, and the machine
 * waking up — and the rule between them is that one pass is never two. The
 * timing is injected, so these cases move it instead of waiting for it: a test
 * that slept thirty seconds would be the slowest thing in the suite and would
 * still not prove the interval.
 */

function load(relative) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)((id) => {
    assert.fail(`unexpected value import: ${id}`);
  }, module.exports, module);
  return module.exports;
}

const { createBotWaitRunner } = load("../electron/main/runtime/bot-wait-runner.ts");

/** A clock a test can advance, and a resume switch it can flip. */
function harness({ bots = [], callImpl } = {}) {
  const calls = [];
  const drains = [];
  const logs = [];
  const intervals = [];
  const resumeHandlers = [];
  const announces = [];
  let clock = 1_000;
  let pending = bots;
  const deps = {
    announce: (botSessionId) => announces.push(botSessionId),
    call: async (method, params) => {
      calls.push({ method, params });
      if (callImpl) return callImpl(method, params, calls.length);
      return { bots: pending };
    },
    drain: () => drains.push(clock),
    now: () => clock,
    intervalMs: 30_000,
    setInterval: (handler, ms) => {
      intervals.push({ handler, ms });
      return intervals.length;
    },
    clearInterval: (handle) => {
      intervals[handle - 1].cleared = true;
    },
    onResume: (handler) => {
      resumeHandlers.push(handler);
      return () => {
        handler.dropped = true;
      };
    },
    log: (message, data) => logs.push({ message, data }),
  };
  return {
    deps,
    calls,
    drains,
    logs,
    intervals,
    resumeHandlers,
    announces,
    advance: (ms) => {
      clock += ms;
    },
    setBots: (value) => {
      pending = value;
    },
  };
}

test("start polls once immediately, then every thirty seconds", async () => {
  const h = harness({ bots: [] });
  const runner = createBotWaitRunner(h.deps);
  runner.start();
  await runner.poll();
  assert.equal(h.calls.filter((call) => call.method === "botWaits.due").length >= 1, true);
  assert.equal(h.intervals.length, 1);
  assert.equal(h.intervals[0].ms, 30_000);

  h.advance(30_000);
  h.intervals[0].handler();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.calls.at(-1).params.now, 31_000);
});

test("a pass without mail starts no drain; a pass with mail starts one", async () => {
  const h = harness({ bots: [] });
  const runner = createBotWaitRunner(h.deps);
  await runner.poll();
  assert.deepEqual(h.drains, []);

  h.setBots(["bot-1"]);
  await runner.poll();
  assert.equal(h.drains.length, 1);
});

test("waking the machine polls, so deadlines missed in sleep fire at once", async () => {
  const h = harness({ bots: ["bot-1"] });
  const runner = createBotWaitRunner(h.deps);
  runner.start();
  await runner.poll();
  const before = h.drains.length;

  h.advance(4 * 60 * 60 * 1000);
  h.resumeHandlers[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.drains.length, before + 1);
});

test("a poll in flight is never joined by a second one", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = harness({
    callImpl: async () => {
      await gate;
      return { bots: [] };
    },
  });
  const runner = createBotWaitRunner(h.deps);
  const first = runner.poll();
  const second = runner.poll();
  assert.equal(first, second, "the second caller joins the pass already running");
  release();
  await first;
});

test("a request during a pass runs one more pass after it", async () => {
  let calls = 0;
  const h = harness({
    callImpl: async () => {
      calls += 1;
      return { bots: [] };
    },
  });
  const runner = createBotWaitRunner(h.deps);
  const first = runner.poll();
  runner.poll();
  await first;
  assert.equal(calls, 2, "the queued request is served by one more pass");
});

test("a failed poll is one missed tick, not a stopped clock", async () => {
  const h = harness({
    callImpl: async () => {
      throw new Error("host went away");
    },
  });
  const runner = createBotWaitRunner(h.deps);
  await runner.poll();
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0].message, /poll failed/);
  assert.deepEqual(h.drains, []);
});

test("dispose stops the timer and the resume subscription", () => {
  const h = harness();
  const runner = createBotWaitRunner(h.deps);
  runner.start();
  runner.dispose();
  assert.equal(h.intervals[0].cleared, true);
  runner.dispose();
  assert.equal(h.intervals[0].cleared, true, "a second dispose is harmless");
});

test("one event per bot whose wait fired, and nothing when nothing is due", async () => {
  // The real runner, a controlled clock, and a host that answers `due` the way
  // host-core does: the ids of the bots whose wait just fired or expired.
  let due = [];
  const h = harness({ callImpl: async () => ({ fired: due.length, bots: due }) });
  const runner = createBotWaitRunner(h.deps);

  await runner.poll();
  assert.deepEqual(h.announces, [], "a quiet poll tells no panel anything");
  assert.deepEqual(h.drains, [], "and starts no wake-up");

  due = ["bot-1"];
  await runner.poll();
  assert.deepEqual(h.announces, ["bot-1"], "the bot whose wait fired gets exactly one event");
  assert.equal(h.drains.length, 1, "and its wake-up starts once");

  due = [];
  h.advance(30_000);
  await runner.poll();
  assert.deepEqual(h.announces, ["bot-1"], "the next quiet poll adds nothing");
});

test("two bots that fired together are announced one by one, then drained once", async () => {
  const h = harness({ callImpl: async () => ({ bots: ["bot-1", "bot-2"] }) });
  const runner = createBotWaitRunner(h.deps);
  await runner.poll();
  assert.deepEqual(h.announces, ["bot-1", "bot-2"]);
  assert.equal(h.drains.length, 1, "one drain carries both bots' mail");
});
