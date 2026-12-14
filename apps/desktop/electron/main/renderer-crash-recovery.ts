/**
 * [INPUT]: 依赖 electron 的 app/dialog、@minih-agent/i18n 的 catalogs/resolveLocale、node:fs 与 node:path 读写崩溃标记、./renderer-recovery 的策略判定、./logger 的 Logger 接口
 * [OUTPUT]: 导出 createRendererCrashRecovery（把策略接到窗口的 render-process-gone 事件）、crashLoopDialogOptions、crashLoopAnswerFromResponse、readRelaunchMarker / writeRelaunchMarker、RELAUNCH_MARKER_FILE
 * [POS]: renderer-recovery.ts 的 Electron 适配层。策略保持可注入的纯函数，磁盘标记与原生对话框只在这里出现，bootstrap/window.ts 只调用 watch()。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { app, dialog, type BrowserWindow, type MessageBoxOptions } from "electron";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { catalogs, resolveLocale } from "@minih-agent/i18n";
import type { Logger } from "./logger";
import {
  recoverRendererAfterGone,
  type RendererGoneDetails,
  type RendererRecoveryLog,
  type RendererRelaunchMarker,
} from "./renderer-recovery";

/**
 * Marker recording that this launch was itself a restart after a renderer crash
 * loop. It survives the restart so the next launch can tell "a fresh browser
 * process fixed it" from "the restart did not help, so the user must decide".
 *
 * Nothing has to clean it up: the guard only trusts a marker a couple of minutes
 * older than this process start, and every further relaunch overwrites it.
 */
export const RELAUNCH_MARKER_FILE = "renderer-crash-relaunch.json";

function markerPath(dataDir: string): string {
  return join(dataDir, RELAUNCH_MARKER_FILE);
}

/** Best-effort read: a missing or malformed marker reads as "no previous relaunch". */
export function readRelaunchMarker(dataDir: string): RendererRelaunchMarker | null {
  try {
    const raw = JSON.parse(readFileSync(markerPath(dataDir), "utf8"));
    const at = Number(raw?.at);
    const reason = typeof raw?.reason === "string" ? raw.reason : "";
    if (!Number.isFinite(at) || reason === "") return null;
    return { at, reason };
  } catch {
    return null;
  }
}

export function writeRelaunchMarker(dataDir: string, marker: RendererRelaunchMarker): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(markerPath(dataDir), JSON.stringify(marker), "utf8");
  } catch {
    // The marker only sharpens the next decision; losing it must not block it.
  }
}

/** Restart / Quit dialog shown when a relaunch already failed the same way. */
export function crashLoopDialogOptions(locale: string): MessageBoxOptions {
  const labels = catalogs[resolveLocale(locale)].rendererCrash;
  return {
    type: "warning",
    title: labels.title,
    message: labels.title,
    detail: labels.body,
    buttons: [labels.quit, labels.restart],
    // A dismissed dialog must not restart the app into the same failure, so the
    // cancel answer is Quit and only an explicit click restarts.
    defaultId: 1,
    cancelId: 0,
    noLink: true,
  };
}

/** Anything that is not an explicit restart ends the app. */
export function crashLoopAnswerFromResponse(response: number): "restart" | "quit" {
  return response === 1 ? "restart" : "quit";
}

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
 * Wires the renderer crash policy to Electron. `app.relaunch()` alone would skip
 * the ordinary shutdown, so the restart goes through the same quit path a user
 * quit does and running turns settle before the new process starts.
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
