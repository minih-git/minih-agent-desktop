/**
 * The renderer crash policy: an isolated crash reloads, a crash loop restarts the
 * whole app, a failed restart asks the user, and a restart that never lands must
 * not become the black window this policy exists to remove.
 *
 * The bug this pins: the window went permanently black because the old policy
 * only ever reloaded. When the BROWSER process cannot allocate the renderer's
 * image-decode shared memory, every reloaded renderer crashes again within a
 * second, so reloading was the loop itself — not the recovery.
 *
 * Timers are injected: the cooldown reload and the restart watchdog are driven
 * by `advance()`, never by real sleeps.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  CRASH_LOOP_THRESHOLD,
  RELAUNCH_ATTRIBUTION_WINDOW_MS,
  RELAUNCH_GUARD_WINDOW_MS,
  RELAUNCH_SETTLE_BUDGET_MS,
  _resetRendererRecoveryForTest,
  recoverRendererAfterGone,
} from "../electron/main/renderer-recovery.ts";

const LAUNCH_STARTED_AT = 1_000_000;

/** A scheduler the test drives by hand: no real timers, no sleeps. */
function fakeScheduler(clock) {
  const pending = new Map();
  let nextId = 1;
  return {
    scheduleTimer(delayMs, onElapsed) {
      const id = nextId++;
      pending.set(id, { at: clock.now + delayMs, onElapsed });
      return { cancel: () => pending.delete(id) };
    },
    /** Fire everything due within `durationMs`, in order, moving the clock along. */
    advance(durationMs) {
      const deadline = clock.now + durationMs;
      for (;;) {
        const due = [...pending.entries()]
          .filter(([, timer]) => timer.at <= deadline)
          .sort((left, right) => left[1].at - right[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        pending.delete(id);
        clock.now = timer.at;
        timer.onElapsed();
      }
      clock.now = deadline;
    },
    get size() {
      return pending.size;
    },
  };
}

function recovery(overrides = {}) {
  const calls = {
    reload: 0,
    relaunch: 0,
    quit: 0,
    askRestart: 0,
    markers: [],
    logs: [],
  };
  const clock = { now: LAUNCH_STARTED_AT };
  const scheduler = fakeScheduler(clock);
  const dependencies = {
    isCurrentWindow: true,
    quitting: false,
    windowCloseAccepted: false,
    windowDestroyed: false,
    webContentsDestroyed: false,
    now: () => clock.now,
    launchStartedAt: LAUNCH_STARTED_AT,
    scheduleTimer: scheduler.scheduleTimer,
    reload: () => calls.reload++,
    relaunch: () => calls.relaunch++,
    quit: () => calls.quit++,
    askRestart: async () => {
      calls.askRestart++;
      return "quit";
    },
    readRelaunchMarker: () => null,
    writeRelaunchMarker: (marker) => calls.markers.push(marker),
    log: (record) => calls.logs.push(record),
    ...overrides,
  };
  return { calls, clock, scheduler, dependencies };
}

const crash = { reason: "crashed", exitCode: 5 };

/** Advance the fake clock by `stepMs`, firing any timer that falls due. */
function tick(rig, stepMs) {
  rig.scheduler.advance(stepMs);
}

/** Drive `count` crashes `stepMs` apart. */
function crashTimes(rig, count, stepMs) {
  const outcomes = [];
  for (let index = 0; index < count; index++) {
    if (index > 0) tick(rig, stepMs);
    outcomes.push(recoverRendererAfterGone(crash, rig.dependencies));
  }
  return outcomes;
}

describe("recoverRendererAfterGone", () => {
  afterEach(() => {
    _resetRendererRecoveryForTest();
  });

  it("reloads the live main window for an isolated crash and keeps the diagnostics", () => {
    const rig = recovery();
    assert.equal(recoverRendererAfterGone(crash, rig.dependencies), "reload");
    assert.equal(rig.calls.reload, 1);
    assert.equal(rig.calls.relaunch, 0);
    assert.deepEqual(rig.calls.logs, [
      { event: "rendererProcessGone", details: crash, outcome: "reload", crashesInWindow: 1 },
    ]);
  });

  it("ignores clean exits, dying windows, and a quitting app", () => {
    const cases = [
      [{ reason: "clean-exit", exitCode: 0 }, {}],
      [{ reason: "crashed", exitCode: 1 }, { isCurrentWindow: false }],
      [{ reason: "crashed", exitCode: 1 }, { quitting: true }],
      [{ reason: "crashed", exitCode: 1 }, { windowCloseAccepted: true }],
      [{ reason: "crashed", exitCode: 1 }, { windowDestroyed: true }],
      [{ reason: "crashed", exitCode: 1 }, { webContentsDestroyed: true }],
    ];

    for (const [details, overrides] of cases) {
      const rig = recovery(overrides);
      assert.equal(recoverRendererAfterGone(details, rig.dependencies), "none");
      assert.equal(rig.calls.reload, 0);
      assert.equal(rig.calls.relaunch, 0);
      assert.equal(rig.calls.quit, 0);
      assert.deepEqual(rig.calls.logs, [
        { event: "rendererProcessGone", details, outcome: "none", crashesInWindow: 0 },
      ]);
    }
  });

  it("keeps new Electron exit reasons recoverable", () => {
    const rig = recovery();
    assert.equal(
      recoverRendererAfterGone(
        { reason: "future-electron-reason", exitCode: 2 },
        rig.dependencies,
      ),
      "reload",
    );
    assert.equal(rig.calls.reload, 1);
  });

  it("delays a second reload inside the cooldown instead of spinning", () => {
    const rig = recovery();
    // Crash 1 at t0 reloads immediately. Crash 2 lands 500 ms later, inside the
    // 2 s cooldown, so its reload is scheduled instead of running now.
    assert.equal(recoverRendererAfterGone(crash, rig.dependencies), "reload");
    assert.equal(rig.calls.reload, 1, "the first crash reloads immediately");
    tick(rig, 500);

    assert.equal(recoverRendererAfterGone(crash, rig.dependencies), "reload");
    assert.equal(rig.calls.reload, 1, "the second reload is scheduled, not immediate");
    tick(rig, 1_500);
    assert.equal(rig.calls.reload, 2, "the delayed reload fired inside the cooldown");

  });
  it(`restarts the app once when ${CRASH_LOOP_THRESHOLD} crashes land inside one minute`, () => {
    const rig = recovery();
    const crashAt = [];
    const outcomes = [];
    for (let index = 0; index < CRASH_LOOP_THRESHOLD; index++) {
      if (index > 0) tick(rig, 700);
      crashAt.push(rig.clock.now);
      outcomes.push(recoverRendererAfterGone(crash, rig.dependencies));
    }

    assert.deepEqual(outcomes, ["reload", "reload", "relaunch"]);
    assert.equal(rig.calls.relaunch, 1, "the crash loop restarts the app exactly once");
    assert.equal(rig.calls.quit, 0, "a restart is not a quit");
    assert.equal(rig.calls.askRestart, 0, "the first loop restarts without asking");
    assert.equal(rig.calls.markers.length, 1);
    assert.equal(rig.calls.markers[0].reason, "crashed");
    assert.equal(
      rig.calls.markers[0].at,
      crashAt[crashAt.length - 1],
      "the marker records the crash that triggered the restart",
    );

    const loopLog = rig.calls.logs.at(-1);
    assert.equal(loopLog.event, "rendererCrashLoop");
    assert.equal(loopLog.outcome, "relaunch");
    assert.equal(loopLog.crashesInWindow, CRASH_LOOP_THRESHOLD);
  });

  it("cancels a cooldown reload when the loop decides to restart", () => {
    const rig = recovery();
    // Crash 1 reloads immediately; crash 2 lands inside the cooldown and arms a
    // delayed reload; crash 3 turns the burst into a restart.
    crashTimes(rig, CRASH_LOOP_THRESHOLD, 500);
    assert.equal(rig.calls.relaunch, 1);

    const reloadsAtRestart = rig.calls.reload;
    tick(rig, 5_000);

    assert.equal(
      rig.calls.reload,
      reloadsAtRestart,
      "a pending cooldown reload must not start a renderer during the shutdown",
    );
  });

  it("refuses to decide again while a restart is already in flight", () => {
    const rig = recovery();
    crashTimes(rig, CRASH_LOOP_THRESHOLD, 500);
    assert.equal(rig.calls.relaunch, 1);

    // A crash while the shutdown is running must not stack a second restart.
    tick(rig, 500);
    assert.equal(recoverRendererAfterGone(crash, rig.dependencies), "none");
    assert.equal(rig.calls.relaunch, 1);
    assert.equal(rig.calls.markers.length, 1);
  });

  it("stops counting crashes that fall outside the one-minute window", () => {
    const rig = recovery();
    const outcomes = [];
    for (const step of [0, 40_000, 40_000, 40_000]) {
      if (step > 0) tick(rig, step);
      outcomes.push(recoverRendererAfterGone(crash, rig.dependencies));
    }

    assert.deepEqual(outcomes, ["reload", "reload", "reload", "reload"]);
    assert.equal(rig.calls.relaunch, 0, "spaced-out crashes never look like a loop");
  });

  it("asks the user when the previous restart hit the same failure", async () => {
    const rig = recovery({
      readRelaunchMarker: () => ({ at: LAUNCH_STARTED_AT - 30_000, reason: "crashed" }),
      askRestart: async () => {
        rig.calls.askRestart++;
        return "quit";
      },
    });

    crashTimes(rig, CRASH_LOOP_THRESHOLD, 400);
    // The dialog decides asynchronously; a dismissed dialog quits.
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(rig.calls.askRestart, 1, "the guard shows the restart dialog");
    assert.equal(rig.calls.quit, 1, "declining the dialog ends the app");
    assert.equal(rig.calls.relaunch, 0, "nothing restarts without an explicit answer");
    assert.equal(rig.calls.logs.at(-1).outcome, "prompt");
  });

  it("restarts again when the user answers the guard with restart", async () => {
    const rig = recovery({
      readRelaunchMarker: () => ({ at: LAUNCH_STARTED_AT - 30_000, reason: "crashed" }),
      askRestart: async () => {
        rig.calls.askRestart++;
        return "restart";
      },
    });

    crashTimes(rig, CRASH_LOOP_THRESHOLD, 400);
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(rig.calls.askRestart, 1);
    assert.equal(rig.calls.relaunch, 1);
    assert.equal(rig.calls.quit, 0);
    assert.equal(rig.calls.markers.length, 1, "the new attempt records its own marker");
  });

  it("restarts without asking when the marker belongs to an older incident", () => {
    const staleMarkers = [
      // A marker older than the attribution window was written for another launch.
      { at: LAUNCH_STARTED_AT - RELAUNCH_ATTRIBUTION_WINDOW_MS - 1, reason: "crashed" },
      // A different failure says nothing about this one.
      { at: LAUNCH_STARTED_AT - 30_000, reason: "oom" },
    ];

    for (const marker of staleMarkers) {
      _resetRendererRecoveryForTest();
      const rig = recovery({ readRelaunchMarker: () => marker });
      crashTimes(rig, CRASH_LOOP_THRESHOLD, 400);
      assert.equal(
        rig.calls.askRestart,
        0,
        `${JSON.stringify(marker)} is not this launch's marker`,
      );
      assert.equal(rig.calls.relaunch, 1);
    }
  });

  it("restarts without asking when the loop starts after the guard window", () => {
    const rig = recovery({
      readRelaunchMarker: () => ({ at: LAUNCH_STARTED_AT - 30_000, reason: "crashed" }),
    });
    tick(rig, RELAUNCH_GUARD_WINDOW_MS + 1);

    crashTimes(rig, CRASH_LOOP_THRESHOLD, 400);

    assert.equal(rig.calls.askRestart, 0, "past the guard window the burst is a new incident");
    assert.equal(rig.calls.relaunch, 1);
  });

  it("reloads when a decided restart never ends the process", () => {
    const rig = recovery();
    crashTimes(rig, CRASH_LOOP_THRESHOLD, 500);
    assert.equal(rig.calls.relaunch, 1, "the loop decided to restart");

    // The shutdown hangs: no new process, the window stays black, and no further
    // render-process-gone will ever arrive. The watchdog is the only thing left.
    const reloadsAtRestart = rig.calls.reload;
    tick(rig, RELAUNCH_SETTLE_BUDGET_MS - 1_000);
    assert.equal(
      rig.calls.reload,
      reloadsAtRestart,
      "nothing acts while the shutdown still has budget",
    );

    // The budget expires here: the watchdog reloads so the window is not left
    // black behind a restart that never happened.
    tick(rig, 1_500);
    assert.equal(rig.calls.reload, reloadsAtRestart + 1, "the window is shown something again");
    assert.equal(rig.calls.relaunch, 1, "and no second restart is stacked");
    assert.equal(rig.calls.logs.at(-1).event, "rendererCrashLoopStalled");

    // The decision is cleared, so the next crash is judged normally instead of
    // being swallowed by a restart that never happens.
    tick(rig, 1_000);
    assert.equal(recoverRendererAfterGone(crash, rig.dependencies), "reload");
  });

  it("reloads when the guard dialog never answers", () => {
    const rig = recovery({
      readRelaunchMarker: () => ({ at: LAUNCH_STARTED_AT - 30_000, reason: "crashed" }),
      askRestart: () => {
        rig.calls.askRestart++;
        return new Promise(() => {});
      },
    });

    crashTimes(rig, CRASH_LOOP_THRESHOLD, 400);
    assert.equal(rig.calls.askRestart, 1, "the dialog is up");
    const reloadsAtPrompt = rig.calls.reload;

    // Nobody answers. The watchdog must still put something on screen instead of
    // leaving the black window behind the dialog.
    tick(rig, RELAUNCH_SETTLE_BUDGET_MS + 1);
    assert.equal(rig.calls.reload, reloadsAtPrompt + 1);
  });
});
