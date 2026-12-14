/**
 * The renderer crash policy: an isolated crash reloads, a crash loop restarts the
 * whole app, and a failed restart asks the user.
 *
 * The bug this pins: the window went permanently black because the old policy
 * only ever reloaded. When the BROWSER process cannot allocate the renderer's
 * image-decode shared memory, every reloaded renderer crashes again within a
 * second, so reloading was the loop itself — not the recovery.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import {
  CRASH_LOOP_THRESHOLD,
  RELAUNCH_ATTRIBUTION_WINDOW_MS,
  RELAUNCH_GUARD_WINDOW_MS,
  RELAUNCH_SETTLE_BUDGET_MS,
  _resetRendererRecoveryForTest,
  recoverRendererAfterGone,
} from "../electron/main/renderer-recovery.ts";

const LAUNCH_STARTED_AT = 1_000_000;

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
  const dependencies = {
    isCurrentWindow: true,
    quitting: false,
    windowCloseAccepted: false,
    windowDestroyed: false,
    webContentsDestroyed: false,
    now: () => clock.now,
    launchStartedAt: LAUNCH_STARTED_AT,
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
  return { calls, clock, dependencies };
}

const crash = { reason: "crashed", exitCode: 5 };

describe("recoverRendererAfterGone", () => {
  afterEach(() => {
    _resetRendererRecoveryForTest();
    mock.timers.reset();
  });

  it("reloads the live main window for an isolated crash and keeps the diagnostics", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });

    const { calls, dependencies } = recovery();
    assert.equal(recoverRendererAfterGone(crash, dependencies), "reload");
    assert.equal(calls.reload, 1);
    assert.equal(calls.relaunch, 0);
    assert.deepEqual(calls.logs, [
      { event: "rendererProcessGone", details: crash, outcome: "reload", crashesInWindow: 1 },
    ]);
  });

  it("ignores clean exits, dying windows, and a quitting app", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });

    const cases = [
      [{ reason: "clean-exit", exitCode: 0 }, {}],
      [{ reason: "crashed", exitCode: 1 }, { isCurrentWindow: false }],
      [{ reason: "crashed", exitCode: 1 }, { quitting: true }],
      [{ reason: "crashed", exitCode: 1 }, { windowCloseAccepted: true }],
      [{ reason: "crashed", exitCode: 1 }, { windowDestroyed: true }],
      [{ reason: "crashed", exitCode: 1 }, { webContentsDestroyed: true }],
    ];

    for (const [details, overrides] of cases) {
      const { calls, dependencies } = recovery(overrides);
      assert.equal(recoverRendererAfterGone(details, dependencies), "none");
      assert.equal(calls.reload, 0);
      assert.equal(calls.relaunch, 0);
      assert.equal(calls.quit, 0);
      assert.deepEqual(calls.logs, [
        { event: "rendererProcessGone", details, outcome: "none", crashesInWindow: 0 },
      ]);
    }
  });

  it("keeps new Electron exit reasons recoverable", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });

    const { calls, dependencies } = recovery();
    assert.equal(
      recoverRendererAfterGone({ reason: "future-electron-reason", exitCode: 2 }, dependencies),
      "reload",
    );
    assert.equal(calls.reload, 1);
  });

  it("delays a second reload inside the cooldown instead of spinning", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });

    const first = recovery();
    assert.equal(recoverRendererAfterGone(crash, first.dependencies), "reload");
    assert.equal(first.calls.reload, 1);

    first.clock.now += 500;
    const second = recovery({ now: first.dependencies.now });
    second.dependencies.launchStartedAt = LAUNCH_STARTED_AT;
    assert.equal(recoverRendererAfterGone(crash, second.dependencies), "reload");
    assert.equal(second.calls.reload, 0, "the reload is scheduled, not immediate");

    mock.timers.tick(1_500);
    assert.equal(second.calls.reload, 1, "the delayed reload fired");
  });

  it(`restarts the app once when ${CRASH_LOOP_THRESHOLD} crashes land inside one minute`, () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { calls, clock, dependencies } = recovery();
    const outcomes = [];
    const crashTimes = [];

    for (let index = 0; index < CRASH_LOOP_THRESHOLD; index++) {
      outcomes.push(recoverRendererAfterGone(crash, dependencies));
      crashTimes.push(clock.now);
      mock.timers.tick(700);
      clock.now += 700;
    }

    assert.deepEqual(outcomes, ["reload", "reload", "relaunch"]);
    assert.equal(calls.relaunch, 1, "the crash loop restarts the app exactly once");
    assert.equal(calls.quit, 0, "a restart is not a quit");
    assert.equal(calls.askRestart, 0, "the first loop restarts without asking");
    assert.equal(calls.markers.length, 1);
    assert.equal(calls.markers[0].reason, "crashed");
    assert.equal(
      calls.markers[0].at,
      crashTimes[crashTimes.length - 1],
      "the marker records the crash that triggered the restart",
    );

    const loopLog = calls.logs.at(-1);
    assert.equal(loopLog.event, "rendererCrashLoop");
    assert.equal(loopLog.outcome, "relaunch");
    assert.equal(loopLog.crashesInWindow, CRASH_LOOP_THRESHOLD);
  });

  it("refuses to decide again while a restart is already in flight", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });

    const { calls, clock, dependencies } = recovery();
    for (let index = 0; index < CRASH_LOOP_THRESHOLD; index++) {
      recoverRendererAfterGone(crash, dependencies);
      mock.timers.tick(500);
      clock.now += 500;
    }
    assert.equal(calls.relaunch, 1);

    // A crash while the shutdown is running must not stack a second restart.
    assert.equal(recoverRendererAfterGone(crash, dependencies), "none");
    assert.equal(calls.relaunch, 1);
    assert.equal(calls.markers.length, 1);
  });

  it("stops counting crashes that fall outside the one-minute window", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });

    const { calls, clock, dependencies } = recovery();
    const outcomes = [];
    for (const step of [0, 40_000, 40_000, 40_000]) {
      clock.now += step;
      mock.timers.tick(step);
      outcomes.push(recoverRendererAfterGone(crash, dependencies));
    }

    assert.deepEqual(outcomes, ["reload", "reload", "reload", "reload"]);
    assert.equal(calls.relaunch, 0, "spaced-out crashes never look like a loop");
  });

  it("asks the user when the previous restart hit the same failure", async () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });

    const { calls, clock, dependencies } = recovery({
      readRelaunchMarker: () => ({ at: LAUNCH_STARTED_AT - 30_000, reason: "crashed" }),
      askRestart: async () => {
        calls.askRestart++;
        return "quit";
      },
    });

    for (let index = 0; index < CRASH_LOOP_THRESHOLD; index++) {
      clock.now += 400;
      mock.timers.tick(400);
      recoverRendererAfterGone(crash, dependencies);
    }
    // The dialog decides asynchronously; a dismissed dialog quits.
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(calls.askRestart, 1, "the guard shows the restart dialog");
    assert.equal(calls.quit, 1, "declining the dialog ends the app");
    assert.equal(calls.relaunch, 0, "nothing restarts without an explicit answer");
    assert.equal(calls.logs.at(-1).outcome, "prompt");
  });

  it("restarts again when the user answers the guard with restart", async () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });

    const { calls, clock, dependencies } = recovery({
      readRelaunchMarker: () => ({ at: LAUNCH_STARTED_AT - 30_000, reason: "crashed" }),
      askRestart: async () => {
        calls.askRestart++;
        return "restart";
      },
    });

    for (let index = 0; index < CRASH_LOOP_THRESHOLD; index++) {
      clock.now += 400;
      mock.timers.tick(400);
      recoverRendererAfterGone(crash, dependencies);
    }
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(calls.askRestart, 1);
    assert.equal(calls.relaunch, 1);
    assert.equal(calls.quit, 0);
    assert.equal(calls.markers.length, 1, "the new attempt records its own marker");
  });

  it("restarts without asking when the marker belongs to an older incident", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });

    const staleMarkers = [
      // A marker older than the attribution window was written for another launch.
      { at: LAUNCH_STARTED_AT - RELAUNCH_ATTRIBUTION_WINDOW_MS - 1, reason: "crashed" },
      // A different failure says nothing about this one.
      { at: LAUNCH_STARTED_AT - 30_000, reason: "oom" },
    ];

    for (const marker of staleMarkers) {
      _resetRendererRecoveryForTest();
      const { calls, clock, dependencies } = recovery({ readRelaunchMarker: () => marker });
      for (let index = 0; index < CRASH_LOOP_THRESHOLD; index++) {
        clock.now += 400;
        mock.timers.tick(400);
        recoverRendererAfterGone(crash, dependencies);
      }
      assert.equal(calls.askRestart, 0, `${JSON.stringify(marker)} is not this launch's marker`);
      assert.equal(calls.relaunch, 1);
    }
  });

  it("restarts without asking when the loop starts after the guard window", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });

    const { calls, clock, dependencies } = recovery({
      readRelaunchMarker: () => ({ at: LAUNCH_STARTED_AT - 30_000, reason: "crashed" }),
    });
    clock.now = LAUNCH_STARTED_AT + RELAUNCH_GUARD_WINDOW_MS + 1;
    mock.timers.tick(clock.now - LAUNCH_STARTED_AT);

    for (let index = 0; index < CRASH_LOOP_THRESHOLD; index++) {
      clock.now += 400;
      mock.timers.tick(400);
      recoverRendererAfterGone(crash, dependencies);
    }

    assert.equal(calls.askRestart, 0, "past the guard window the burst is a new incident");
    assert.equal(calls.relaunch, 1);
  });
  it("reloads again when a decided restart never ends the process", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });

    const { calls, clock, dependencies } = recovery();
    for (let index = 0; index < CRASH_LOOP_THRESHOLD; index++) {
      recoverRendererAfterGone(crash, dependencies);
      mock.timers.tick(500);
      clock.now += 500;
    }
    assert.equal(calls.relaunch, 1, "the loop decided to restart");

    // The shutdown hangs: no new process, the window stays black. Once the
    // settle budget is spent the policy must act again instead of waiting
    // forever, which is exactly the failure being fixed.
    clock.now += RELAUNCH_SETTLE_BUDGET_MS + 1;
    mock.timers.tick(RELAUNCH_SETTLE_BUDGET_MS + 1);
    // Only the reloads this decision causes are asserted: the earlier crashes
    // in the burst left their own cooldown timer behind.
    const reloadsBefore = calls.reload;
    assert.equal(recoverRendererAfterGone(crash, dependencies), "reload");
    assert.equal(calls.reload, reloadsBefore + 1, "the window is shown something again");
    assert.equal(calls.relaunch, 1, "and no second restart is stacked");
  });
});
