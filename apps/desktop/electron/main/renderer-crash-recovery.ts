/**
 * [INPUT]: electron 的 app/dialog；`./renderer-recovery` 的决策函数；`./renderer-crash-marker` 的持久化；`./renderer-crash-dialog` 的对话框契约；`./renderer-crash-relaunch` 的两个出口；`./logger`。
 * [OUTPUT]: `createRendererCrashRecovery` —— 把崩溃策略接到一个 BrowserWindow；`createRendererCrashRecoveryForApp` —— 应用侧一次装好全部依赖。
 * [POS]: 决策与 Electron 之间的唯一适配层。策略本身不碰窗口、磁盘、定时器或对话框；
 *   `bootstrap/window.ts` 只调用 `watch()`。两个出口都必须先登记「退出已确认」，
 *   所以它们在这里装配而不是由调用方重复书写。
 */
import { app, dialog, type BrowserWindow } from "electron";
import type { Logger } from "./logger";
import { crashLoopAnswerFromResponse, crashLoopDialogOptions } from "./renderer-crash-dialog";
import { readRelaunchMarker, writeRelaunchMarker } from "./renderer-crash-marker";
import {
  requestRendererCrashQuit,
  requestRendererCrashRelaunch,
} from "./renderer-crash-relaunch";
import {
  recoverRendererAfterGone,
  type RendererGoneDetails,
  type RendererRecoveryLog,
  type RendererRecoveryTimer,
} from "./renderer-recovery";

export type RendererCrashRecoveryDependencies = Readonly<{
  dataDir: string;
  /** Wall clock of this launch; the relaunch guard needs it. */
  launchStartedAt: number;
  getLocale: () => string;
  quitting: () => boolean;
  logger: Pick<Logger, "app">;
  /** Restarts the app with the quit already confirmed. */
  relaunch: () => void;
  /** Ends the app with the quit already confirmed (the guard's Quit answer). */
  quit: () => void;
}>;

/**
 * Application-level wiring: one call builds the recovery with both exits already
 * carrying the "quit is confirmed" step. Keeping that step here means a caller
 * cannot forget it, and `index.ts` only names the app-level effects.
 */
export type RendererCrashRecoveryAppDependencies = Readonly<{
  dataDir: string;
  launchStartedAt: number;
  getLocale: () => string;
  quitting: () => boolean;
  logger: Pick<Logger, "app">;
  /** Marks the ordinary quit as already agreed, before any exit runs. */
  confirmQuit: () => void;
}>;

export function createRendererCrashRecoveryForApp({
  dataDir,
  launchStartedAt,
  getLocale,
  quitting,
  logger,
  confirmQuit,
}: RendererCrashRecoveryAppDependencies): RendererCrashRecovery {
  return createRendererCrashRecovery({
    dataDir,
    launchStartedAt,
    getLocale,
    quitting,
    logger,
    relaunch: () =>
      requestRendererCrashRelaunch({
        confirmQuit,
        relaunchApp: () => app.relaunch(),
        quit: () => app.quit(),
      }),
    quit: () =>
      requestRendererCrashQuit({
        confirmQuit,
        quit: () => app.quit(),
      }),
  });
}

export type RendererCrashRecovery = Readonly<{
  /** Attach the crash policy to one window. */
  watch: (
    window: BrowserWindow,
    isWindowClosing: () => boolean,
    isCurrentWindow: () => boolean,
  ) => void;
}>;

/**
 * Timers here only serve a decision that must survive a dead renderer. They are
 * unref'd so a pending watchdog or cooldown never keeps the app alive by itself.
 */
function scheduleTimer(delayMs: number, onElapsed: () => void): RendererRecoveryTimer {
  const timer = setTimeout(onElapsed, delayMs);
  timer.unref?.();
  return {
    cancel: () => clearTimeout(timer),
  };
}

/**
 * Wires the renderer crash policy to Electron. A restart still runs the ordinary
 * shutdown (the injected `relaunch`), so running turns settle and persistence
 * flushes exactly as on a user quit.
 */
export function createRendererCrashRecovery({
  dataDir,
  launchStartedAt,
  getLocale,
  quitting,
  logger,
  relaunch,
  quit,
}: RendererCrashRecoveryDependencies): RendererCrashRecovery {
  const log = (record: RendererRecoveryLog) => {
    const level =
      record.event === "rendererProcessGone"
        ? record.details.reason === "clean-exit"
          ? "info"
          : "warn"
        : "error";
    logger.app("diagnostics", level, "renderer process exited", {
      event: record.event,
      data: {
        reason: record.details.reason,
        exitCode: record.details.exitCode,
        outcome: record.outcome,
        crashesInWindow: record.crashesInWindow,
      },
    });
  };

  return {
    watch: (window, isWindowClosing, isCurrentWindow) => {
      const askRestart = async (): Promise<"restart" | "quit"> => {
        const options = crashLoopDialogOptions(getLocale());
        const { response } =
          window.isDestroyed()
            ? await dialog.showMessageBox(options)
            : await dialog.showMessageBox(window, options);
        return crashLoopAnswerFromResponse(response);
      };

      window.webContents.on(
        "render-process-gone",
        (_event, details: RendererGoneDetails) => {
          recoverRendererAfterGone(details, {
            isCurrentWindow: isCurrentWindow(),
            quitting: quitting(),
            windowCloseAccepted: isWindowClosing(),
            windowDestroyed: window.isDestroyed(),
            webContentsDestroyed: window.webContents.isDestroyed(),
            now: Date.now,
            launchStartedAt,
            scheduleTimer,
            reload: () => window.webContents.reload(),
            relaunch,
            quit,
            askRestart,
            readRelaunchMarker: () => readRelaunchMarker(dataDir),
            writeRelaunchMarker: (marker) => writeRelaunchMarker(dataDir, marker),
            log,
          });
        },
      );
    },
  };
}
