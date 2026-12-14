/**
 * [INPUT]: 无外部模块依赖；重启与退出动作、以及「退出已确认」都由调用方注入。
 * [OUTPUT]: `requestRendererCrashRelaunch` / `requestRendererCrashQuit` —— 崩溃循环的两种出口。
 * [POS]: 崩溃循环决策与 Electron 之间的出口编排。真正的停机顺序由 bootstrap/shutdown.ts
 *   的 before-quit 负责；本文件只保证「先登记退出已确认，再发起动作」这个顺序，并因此
 *   可以在没有 Electron 运行时的情况下断言。
 *
 * 为什么必须先确认：两条出口都不是用户主动发起的普通退出。若不登记，before-quit 会再弹一次
 * 普通退出确认框；用户一旦取消，渲染进程已死、又没有任何东西能再触发一次崩溃决策，窗口就
 * 永久黑屏——正是这次要修的故障。
 */

export type RendererCrashExitDependencies = Readonly<{
  /** Marks the quit as already agreed, before anything else happens. */
  confirmQuit: () => void;
  /** Ends the app; the ordinary before-quit shutdown path runs from here. */
  quit: () => void;
}>;

export type RendererCrashRelaunchDependencies = RendererCrashExitDependencies &
  Readonly<{
    /**
     * Asks Electron to start a new process after this one exits. Called between
     * the confirmation and the quit: the new process must be requested before the
     * old one begins tearing down.
     */
    relaunchApp: () => void;
  }>;

/**
 * A reload cannot repair a browser process that fails to allocate the renderer's
 * image-decode shared memory, so a crash loop only ends in a fresh browser
 * process. The restart still runs the ordinary shutdown (turns settle,
 * persistence flushes), because `relaunch()` on its own starts the new process
 * while this one is still tearing down.
 */
export function requestRendererCrashRelaunch({
  confirmQuit,
  relaunchApp,
  quit,
}: RendererCrashRelaunchDependencies): void {
  confirmQuit();
  relaunchApp();
  quit();
}

/**
 * The crash-loop guard's Quit answer, and the exit taken when its dialog cannot
 * be answered. Pre-confirmed for the same reason the restart is: the user already
 * decided, and the window has nothing left to ask with.
 */
export function requestRendererCrashQuit({
  confirmQuit,
  quit,
}: RendererCrashExitDependencies): void {
  confirmQuit();
  quit();
}
