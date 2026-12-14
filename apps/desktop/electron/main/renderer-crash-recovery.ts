/**
 * [INPUT]: electron 的 app/dialog；`./renderer-recovery` 的决策函数；`./renderer-crash-marker` 的持久化；`./renderer-crash-dialog` 的对话框契约；`./logger`。
 * [OUTPUT]: `createRendererCrashRecovery` —— 把崩溃策略接到一个 BrowserWindow。
 * [POS]: 决策与 Electron 之间的唯一适配层。策略本身不碰窗口、磁盘或对话框，
 *   `bootstrap/window.ts` 只调用 `watch()`。
 */
import { app, dialog, type BrowserWindow } from "electron";
import type { Logger } from "./logger";
import { crashLoopAnswerFromResponse, crashLoopDialogOptions } from "./renderer-crash-dialog";
import { readRelaunchMarker, writeRelaunchMarker } from "./renderer-crash-marker";
import {
  recoverRendererAfterGone,
  type RendererGoneDetails,
  type RendererRecoveryLog,
} from "./renderer-recovery";

export type RendererCrashRecoveryDependencies = Readonly<{
  dataDir: string;
  /** Wall clock of this launch; the relaunch guard needs it. */
  launchStartedAt: number;
  getLocale: () => string;
  quitting: () => boolean;
  logger: Pick<Logger, "app">;
  /** Restarts the app through the ordinary shutdown path. */
  relaunch: () => void;
}>;

export type RendererCrashRecovery = Readonly<{
  /** Attach the crash policy to one window. */
  watch: (
    window: BrowserWindow,
    isWindowClosing: () => boolean,
    isCurrentWindow: () => boolean,
  ) => void;
}>;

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
}: RendererCrashRecoveryDependencies): RendererCrashRecovery {
  const log = (record: RendererRecoveryLog) => {
    const level =
      record.event === "rendererCrashLoop"
        ? "error"
        : record.details.reason === "clean-exit"
          ? "info"
          : "warn";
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
            reload: () => window.webContents.reload(),
            relaunch,
            quit: () => app.quit(),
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
