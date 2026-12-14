/**
 * [INPUT]: `@minih-agent/i18n` 的 catalogs 与 resolveLocale；`electron` 仅取其选项类型。
 * [OUTPUT]: `crashLoopDialogOptions`（原生 Restart / Quit 对话框的完整选项）、`crashLoopAnswerFromResponse`（把点击翻成答案）。
 * [POS]: `renderer-crash-recovery.ts` 的对话框文案与按钮契约。放在这里是为了能在没有 Electron
 *   运行时断言按钮顺序、取消落点和每个语种的文案，而不只是断言"弹了对话框"。
 */
import type { MessageBoxOptions } from "electron";
import { catalogs, resolveLocale } from "@minih-agent/i18n";

/**
 * The dialog shown when an automatic restart did not clear the crash loop: the
 * window cannot draw anything in that state, so the choice has to be native.
 */
export function crashLoopDialogOptions(locale: string): MessageBoxOptions {
  const labels = catalogs[resolveLocale(locale)].rendererCrash;
  return {
    type: "warning",
    title: labels.title,
    message: labels.title,
    detail: labels.body,
    buttons: [labels.quit, labels.restart],
    // A dismissed dialog must not restart the app into the same failure: the
    // default and the cancel answer are both Quit, and only an explicit click
    // on the second button restarts.
    defaultId: 1,
    cancelId: 0,
    noLink: true,
  };
}

/** Anything that is not the restart button ends the app. */
export function crashLoopAnswerFromResponse(response: number): "restart" | "quit" {
  return response === 1 ? "restart" : "quit";
}
