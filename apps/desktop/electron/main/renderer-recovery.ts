/**
 * [INPUT]: 无外部模块依赖；状态与副作用（时钟、reload/relaunch/quit、崩溃标记持久化、日志）全部由调用方注入。
 * [OUTPUT]: `recoverRendererAfterGone` —— 渲染进程退出后的唯一决策（reload / relaunch / prompt / none）。
 * [POS]: 主进程渲染进程崩溃策略的判定点。`renderer-crash-recovery.ts` 把它接到
 *   `render-process-gone` 事件并注入 Electron 副作用；本文件不持有窗口、进程或磁盘句柄，
 *   因此能在 `node --test` 中用假时钟覆盖每个决策分支。
 */

export type RendererGoneDetails = Readonly<{
  reason: string;
  exitCode: number;
}>;

/**
 * The on-disk proof that a launch asked the app to restart itself after a
 * renderer crash loop. A relaunch that lands on the same failure means a fresh
 * browser process did not help, so the next decision needs the user.
 */
export type RendererRelaunchMarker = Readonly<{
  /** Wall clock of the relaunch request, in milliseconds. */
  at: number;
  /** The renderer exit reason that caused it. */
  reason: string;
}>;

/**
 * - `none`: nothing ran (clean exit, dying window, app quitting, restart pending).
 * - `reload`: the renderer is reloaded; an isolated crash is handled in place.
 * - `relaunch`: the whole app restarts, because only a new browser process
 *   clears a shared-memory failure in the browser process.
 * - `prompt`: the previous relaunch hit the same failure, so the user chooses.
 */
export type RendererRecoveryOutcome = "none" | "reload" | "relaunch" | "prompt";

export type RendererRecoveryLog = Readonly<{
  event: "rendererProcessGone" | "rendererCrashLoop";
  details: RendererGoneDetails;
  outcome: RendererRecoveryOutcome;
  /** Non-clean renderer exits inside the crash-loop window, this one included. */
  crashesInWindow: number;
}>;

export type RendererRecoveryDependencies = Readonly<{
  isCurrentWindow: boolean;
  quitting: boolean;
  windowCloseAccepted: boolean;
  windowDestroyed: boolean;
  webContentsDestroyed: boolean;
  /** Injected clock, so the sliding window and cooldown are deterministic. */
  now: () => number;
  /** Wall clock of this process launch. */
  launchStartedAt: number;
  reload: () => void;
  /** Restarts the app through the ordinary shutdown path. */
  relaunch: () => void;
  /** Ends the app without restarting; only the crash-loop guard uses it. */
  quit: () => void;
  /** Asks the user whether to restart again; only the crash-loop guard uses it. */
  askRestart: () => Promise<"restart" | "quit">;
  readRelaunchMarker: () => RendererRelaunchMarker | null;
  writeRelaunchMarker: (marker: RendererRelaunchMarker) => void;
  log: (record: RendererRecoveryLog) => void;
}>;

/**
 * How long before this process started a relaunch marker must have been written
 * for this launch to count as its result. A marker from an older incident says
 * nothing about this launch, so it cannot block a restart.
 */
export const RELAUNCH_ATTRIBUTION_WINDOW_MS = 2 * 60_000;

/**
 * How long after start a crash burst still counts as the failure the previous
 * relaunch was meant to clear. Past it, the burst is a new incident.
 */
export const RELAUNCH_GUARD_WINDOW_MS = 5 * 60_000;

/**
 * How long a decided restart may take to actually end this process. The shutdown
 * it starts is bounded, but a restart that never lands must not become the
 * permanent black window this policy exists to remove: past this budget the
 * decision is cleared, so the next crash reaches the guard again.
 */
export const RELAUNCH_SETTLE_BUDGET_MS = 30_000;

/**
 * Minimum milliseconds between automatic reloads. A renderer that crashes again
 * within this window is still reloaded, but the reload is delayed so the process
 * is not spinning in a tight crash loop.
 */
const CRASH_COOLDOWN_MS = 2_000;

/** Non-clean crashes inside this window are counted as one crash loop. */
export const CRASH_LOOP_WINDOW_MS = 60_000;

/**
 * Crashes inside the window that turn a reload into an app relaunch. A renderer
 * that cannot decode an image crashes again within a second or two, so a
 * three-crash burst is already a loop nobody can work in.
 */
export const CRASH_LOOP_THRESHOLD = 3;

/** Tracks the last reload timestamp. */
let lastReloadTimestamp = 0;

/** Non-clean crash timestamps inside the current sliding window, oldest first. */
let recentCrashTimestamps: number[] = [];

/** Wall clock of a decided restart whose shutdown has not ended the process yet. */
let restartDecisionAt: number | null = null;

/**
 * The marker found on disk the first time this launch had to decide, cached so
 * the marker this launch writes can never be mistaken for a previous launch's.
 */
let priorRelaunchMarker: RendererRelaunchMarker | null | undefined;

/**
 * Reset internal state. Exposed exclusively for deterministic tests; production
 * code must never call this.
 */
export function _resetRendererRecoveryForTest(): void {
  lastReloadTimestamp = 0;
  recentCrashTimestamps = [];
  restartDecisionAt = null;
  priorRelaunchMarker = undefined;
}

function recoveryApplies(
  details: RendererGoneDetails,
  dependencies: RendererRecoveryDependencies,
): boolean {
  return (
    details.reason !== "clean-exit" &&
    dependencies.isCurrentWindow &&
    !dependencies.quitting &&
    !dependencies.windowCloseAccepted &&
    !dependencies.windowDestroyed &&
    !dependencies.webContentsDestroyed
  );
}

/**
 * This launch is the result of a relaunch for the same failure and is still
 * inside the guard window: restarting again without telling the user would loop.
 */
function relaunchAlreadyFailed(
  details: RendererGoneDetails,
  marker: RendererRelaunchMarker | null,
  now: number,
  launchStartedAt: number,
): boolean {
  if (!marker) return false;
  if (marker.reason !== details.reason) return false;
  const markerAge = launchStartedAt - marker.at;
  if (markerAge < 0 || markerAge > RELAUNCH_ATTRIBUTION_WINDOW_MS) return false;
  return now - launchStartedAt <= RELAUNCH_GUARD_WINDOW_MS;
}

/**
 * Decide what an unexpected renderer exit means while its owning app window is
 * live: reload for an isolated crash, relaunch the app for a crash loop, and ask
 * the user when the relaunch already failed the same way.
 */
export function recoverRendererAfterGone(
  details: RendererGoneDetails,
  dependencies: RendererRecoveryDependencies,
): RendererRecoveryOutcome {
  const now = dependencies.now();

  if (restartDecisionAt !== null) {
    if (now - restartDecisionAt < RELAUNCH_SETTLE_BUDGET_MS) {
      // The restart owns this burst; a second decision here would stack another
      // shutdown on top of the one already running.
      dependencies.log({
        event: "rendererProcessGone",
        details,
        outcome: "none",
        crashesInWindow: recentCrashTimestamps.length,
      });
      return "none";
    }
    // The restart was decided but never ended the process. Whatever blocked it,
    // the window must not stay black, so the decision is dropped and this crash
    // is judged on its own.
    restartDecisionAt = null;
  }

  if (!recoveryApplies(details, dependencies)) {
    dependencies.log({
      event: "rendererProcessGone",
      details,
      outcome: "none",
      crashesInWindow: recentCrashTimestamps.length,
    });
    return "none";
  }

  recentCrashTimestamps = recentCrashTimestamps.filter(
    (timestamp) => now - timestamp < CRASH_LOOP_WINDOW_MS,
  );
  recentCrashTimestamps.push(now);
  const crashesInWindow = recentCrashTimestamps.length;

  if (crashesInWindow >= CRASH_LOOP_THRESHOLD) {
    return recoverRendererCrashLoop(details, dependencies, now, crashesInWindow);
  }

  dependencies.log({
    event: "rendererProcessGone",
    details,
    outcome: "reload",
    crashesInWindow,
  });
  const elapsed = now - lastReloadTimestamp;
  lastReloadTimestamp = now;
  if (elapsed < CRASH_COOLDOWN_MS) {
    // Delay the reload instead of spinning, but keep it short: the user sees a
    // brief blank rather than a frozen app.
    setTimeout(() => dependencies.reload(), CRASH_COOLDOWN_MS - elapsed);
  } else {
    dependencies.reload();
  }
  return "reload";
}

/**
 * A reload cannot repair a browser process that fails to allocate the renderer's
 * image-decode shared memory: every reloaded renderer crashes again as soon as
 * it decodes an image. Only a fresh browser process changes that, so the loop
 * breaks by restarting the app.
 */
function recoverRendererCrashLoop(
  details: RendererGoneDetails,
  dependencies: RendererRecoveryDependencies,
  now: number,
  crashesInWindow: number,
): RendererRecoveryOutcome {
  if (priorRelaunchMarker === undefined) {
    priorRelaunchMarker = dependencies.readRelaunchMarker();
  }
  // This decision owns the burst until the process actually ends.
  restartDecisionAt = now;
  recentCrashTimestamps = [];

  const restart = () => {
    dependencies.writeRelaunchMarker({ at: now, reason: details.reason });
    dependencies.relaunch();
  };

  if (
    relaunchAlreadyFailed(details, priorRelaunchMarker, now, dependencies.launchStartedAt)
  ) {
    dependencies.log({
      event: "rendererCrashLoop",
      details,
      outcome: "prompt",
      crashesInWindow,
    });
    // A prompt nobody answers must still end with a usable app next launch, so a
    // rejected or failed dialog quits instead of leaving a black window.
    const failClosed = () => dependencies.quit();
    void dependencies.askRestart().then((choice) => {
      if (choice === "restart") restart();
      else failClosed();
    }, failClosed);
    return "prompt";
  }

  dependencies.log({
    event: "rendererCrashLoop",
    details,
    outcome: "relaunch",
    crashesInWindow,
  });
  restart();
  return "relaunch";
}
