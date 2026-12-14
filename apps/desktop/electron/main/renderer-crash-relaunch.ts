/**
 * [INPUT]: electron 的 app，以及调用方注入的「设置已确认退出」与「发起退出」两个动作。
 * [OUTPUT]: `requestRendererCrashRelaunch` —— 渲染进程崩溃循环时重启整个应用。
 * [POS]: index.ts 的唯一重启入口。它只安排重启用意与退出，真正的停机顺序由
 *   bootstrap/shutdown.ts 的 before-quit 负责。重启通知（`app.relaunch`）必须先于
 *   退出登记，否则新进程会在旧进程仍停机时启动。
 */

import { app } from "electron";

export type RendererCrashRelaunchDependencies = Readonly<{
  /**
   * Marks the quit as already agreed. The restart is not a user quit, so the
   * confirmation dialog must not stand between the crash loop and the restart,
   * and the shutdown must run immediately.
   */
  confirmQuit: () => void;
  /** Ends the app; the ordinary before-quit shutdown path runs from here. */
  quit: () => void;
}>;

/**
 * A reload cannot repair a browser process that fails to allocate the renderer's
 * image-decode shared memory, so a crash loop only ends in a fresh browser
 * process. The restart still runs the ordinary shutdown (turns settle,
 * persistence flushes), because `app.relaunch()` on its own starts the new
 * process while this one is still tearing down.
 */
export function requestRendererCrashRelaunch({
  confirmQuit,
  quit,
}: RendererCrashRelaunchDependencies): void {
  confirmQuit();
  // No extra arguments: the new process must launch exactly like this one.
  app.relaunch();
  quit();
}
